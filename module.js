'use strict';

/**
 * persistent-priority-queue / module.js
 *
 * Exports: { PriorityQueue }
 *
 * Architecture
 * ─────────────────────────────────────────────────────────────────────────────
 *  PriorityQueue
 *    └─ MinMaxHeap   – in-memory heap + O(1) id→index map
 *    └─ PostgresStore – thin pg wrapper (load / insertRow / updateRow / deleteRow)
 *
 * Every public method is async so the caller always gets a Promise.
 * Heap mutations happen first (fast, in-memory); Postgres writes follow.
 * This "write-through" strategy means the DB always reflects the logical state
 * of the heap, and a crash-recovered queue can be rehydrated via load().
 *
 * Min-Max Heap summary
 * ─────────────────────────────────────────────────────────────────────────────
 * A binary heap where levels alternate between "min" and "max" levels:
 *   level 0 (root)  – min level  → heap[0] is the global minimum
 *   level 1         – max level  → heap[1] or heap[2] is the global maximum
 *   level 2         – min level  … and so on
 *
 * This gives O(1) peek at both extremes and O(log n) insert / extract / update.
 *
 * Reference: Atkinson et al. "Min-Max Heaps and Generalized Priority Queues"
 *            Communications of the ACM, 1986.
 */

const { Pool } = require('pg');
const { randomUUID } = require('crypto');
require('dotenv').config();

// ─────────────────────────────────────────────────────────────────────────────
// Utility helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Zero-indexed level of a node (root = 0). */
function levelOf(index) {
  return Math.floor(Math.log2(index + 1));
}

/** True when index sits on a min-level of the min-max heap. */
function isMinLevel(index) {
  return levelOf(index) % 2 === 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// MinMaxHeap
// ─────────────────────────────────────────────────────────────────────────────

class MinMaxHeap {
  constructor() {
    /** @type {{ id: string, priority: number, value: * }[]} */
    this._heap = [];

    /** id → current index in _heap, kept in sync on every swap. O(1) lookup. */
    this._indexMap = new Map();
  }

  get size() {
    return this._heap.length;
  }

  isEmpty() {
    return this._heap.length === 0;
  }

  // ── Internal helpers ────────────────────────────────────────────────────

  _swap(i, j) {
    const hi = this._heap[i];
    const hj = this._heap[j];
    this._heap[i] = hj;
    this._heap[j] = hi;
    this._indexMap.set(hj.id, i);
    this._indexMap.set(hi.id, j);
  }

  _parent(i)      { return Math.floor((i - 1) / 2); }
  _leftChild(i)   { return 2 * i + 1; }
  _rightChild(i)  { return 2 * i + 2; }
  _hasParent(i)   { return i > 0; }

  /**
   * Returns index of the smallest-priority child or grandchild of i,
   * or -1 if i is a leaf.
   */
  _smallestDescendant(i) {
    return this._bestDescendant(i, (a, b) => a < b);
  }

  /**
   * Returns index of the largest-priority child or grandchild of i,
   * or -1 if i is a leaf.
   */
  _largestDescendant(i) {
    return this._bestDescendant(i, (a, b) => a > b);
  }

  _bestDescendant(i, cmp) {
    const n = this._heap.length;
    const candidates = [];
    const l = this._leftChild(i);
    const r = this._rightChild(i);
    if (l < n) {
      candidates.push(l);
      if (r < n) candidates.push(r);
      // grandchildren
      for (const child of [l, r]) {
        if (child >= n) break;
        const gl = this._leftChild(child);
        const gr = this._rightChild(child);
        if (gl < n) candidates.push(gl);
        if (gr < n) candidates.push(gr);
      }
    }
    if (candidates.length === 0) return -1;
    return candidates.reduce((best, idx) =>
      cmp(this._heap[idx].priority, this._heap[best].priority) ? idx : best
    , candidates[0]);
  }

  // ── Push-up (bubble-up) ─────────────────────────────────────────────────

  _pushUp(i) {
    if (isMinLevel(i)) {
      const p = this._parent(i);
      if (this._hasParent(i) && this._heap[i].priority > this._heap[p].priority) {
        this._swap(i, p);
        this._pushUpMax(p);
      } else {
        this._pushUpMin(i);
      }
    } else {
      const p = this._parent(i);
      if (this._hasParent(i) && this._heap[i].priority < this._heap[p].priority) {
        this._swap(i, p);
        this._pushUpMin(p);
      } else {
        this._pushUpMax(i);
      }
    }
  }

  _pushUpMin(i) {
    // grandparent
    const gp = this._parent(this._parent(i));
    if (i > 2 && this._heap[i].priority < this._heap[gp].priority) {
      this._swap(i, gp);
      this._pushUpMin(gp);
    }
  }

  _pushUpMax(i) {
    const gp = this._parent(this._parent(i));
    if (i > 2 && this._heap[i].priority > this._heap[gp].priority) {
      this._swap(i, gp);
      this._pushUpMax(gp);
    }
  }

  // ── Push-down (trickle-down) ─────────────────────────────────────────────

  _pushDown(i) {
    if (isMinLevel(i)) {
      this._pushDownMin(i);
    } else {
      this._pushDownMax(i);
    }
  }

  _pushDownMin(i) {
    const m = this._smallestDescendant(i);
    if (m === -1) return;
    if (this._heap[m].priority < this._heap[i].priority) {
      this._swap(i, m);
      // m was a grandchild
      if (m > this._rightChild(i)) {
        const pm = this._parent(m);
        if (this._heap[m].priority > this._heap[pm].priority) {
          this._swap(m, pm);
        }
        this._pushDownMin(m);
      }
    }
  }

  _pushDownMax(i) {
    const m = this._largestDescendant(i);
    if (m === -1) return;
    if (this._heap[m].priority > this._heap[i].priority) {
      this._swap(i, m);
      if (m > this._rightChild(i)) {
        const pm = this._parent(m);
        if (this._heap[m].priority < this._heap[pm].priority) {
          this._swap(m, pm);
        }
        this._pushDownMax(m);
      }
    }
  }

  // ── Public heap operations (synchronous, no DB side-effects) ────────────

  /**
   * Insert an element. Returns the assigned element object { id, priority, value }.
   * @param {string} id       – stable UUID supplied by caller
   * @param {number} priority
   * @param {*}      value
   */
  insert(id, priority, value) {
    const element = { id, priority, value };
    this._heap.push(element);
    const i = this._heap.length - 1;
    this._indexMap.set(id, i);
    this._pushUp(i);
    return element;
  }

  /** Read minimum without removing. Returns null if empty. */
  peekMin() {
    return this._heap[0] ?? null;
  }

  /** Read maximum without removing. Returns null if empty. */
  peekMax() {
    if (this._heap.length === 0) return null;
    if (this._heap.length === 1) return this._heap[0];
    if (this._heap.length === 2) return this._heap[1];
    // Max lives in one of the two children of the root
    return this._heap[1].priority >= this._heap[2].priority
      ? this._heap[1]
      : this._heap[2];
  }

  /**
   * Remove and return the minimum element, or null if empty.
   */
  extractMin() {
    if (this._heap.length === 0) return null;
    return this._removeAt(0);
  }

  /**
   * Remove and return the maximum element, or null if empty.
   */
  extractMax() {
    if (this._heap.length === 0) return null;
    if (this._heap.length === 1) return this._removeAt(0);
    if (this._heap.length === 2) return this._removeAt(1);
    const maxIdx = this._heap[1].priority >= this._heap[2].priority ? 1 : 2;
    return this._removeAt(maxIdx);
  }

  /**
   * Update the priority of an element identified by id.
   * Returns the updated element, or null if not found.
   */
  updatePriority(id, newPriority) {
    const i = this._indexMap.get(id);
    if (i === undefined) return null;
    this._heap[i].priority = newPriority;
    // Both directions may be needed after an arbitrary priority change
    this._pushUp(i);
    // After pushUp, the element may or may not have moved; re-fetch its index
    this._pushDown(this._indexMap.get(id));
    return this._heap[this._indexMap.get(id)];
  }

  /**
   * Remove element by id. Returns removed element or null if not found.
   */
  remove(id) {
    const i = this._indexMap.get(id);
    if (i === undefined) return null;
    return this._removeAt(i);
  }

  /** Internal: swap element at i with the last, pop, then restore heap order. */
  _removeAt(i) {
    const removed = this._heap[i];
    const last = this._heap.length - 1;

    if (i !== last) {
      this._swap(i, last);
      this._heap.pop();
      this._indexMap.delete(removed.id);
      // Restore heap property at position i
      this._pushDown(i);
      this._pushUp(i);
    } else {
      this._heap.pop();
      this._indexMap.delete(removed.id);
    }

    return removed;
  }

  /** Bulk-load elements (used when recovering from Postgres). */
  loadAll(elements) {
    // Build heap from scratch using Floyd's O(n) heapify
    this._heap = elements.map(e => ({ id: e.id, priority: e.priority, value: e.value }));
    this._indexMap.clear();
    this._heap.forEach((e, i) => this._indexMap.set(e.id, i));
    // Heapify: push-down from last internal node upward
    for (let i = Math.floor(this._heap.length / 2) - 1; i >= 0; i--) {
      this._pushDown(i);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PostgresStore
// ─────────────────────────────────────────────────────────────────────────────

class PostgresStore {
  /**
   * @param {string|object} connectionConfig
   *   Either a DATABASE_URL string or a pg Pool config object.
   */
  constructor(connectionConfig) {
    const config = typeof connectionConfig === 'string'
      ? { connectionString: connectionConfig }
      : connectionConfig;
    this._pool = new Pool(config);
  }

  /**
   * Fetch all rows from the DB, ordered by priority ASC.
   * @returns {Promise<{ id: string, priority: number, value: * }[]>}
   */
  async load() {
    const { rows } = await this._pool.query(
      'SELECT id, priority, value FROM pq_elements ORDER BY priority ASC'
    );
    return rows.map(r => ({
      id:       r.id,
      priority: parseFloat(r.priority),
      value:    r.value,
    }));
  }

  /**
   * @param {string} id
   * @param {number} priority
   * @param {*}      value  – will be serialised to JSONB
   */
  async insertRow(id, priority, value) {
    await this._pool.query(
      'INSERT INTO pq_elements (id, priority, value) VALUES ($1, $2, $3)',
      [id, priority, JSON.stringify(value)]
    );
  }

  /**
   * @param {string} id
   * @param {number} newPriority
   */
  async updateRow(id, newPriority) {
    await this._pool.query(
      'UPDATE pq_elements SET priority = $2 WHERE id = $1',
      [id, newPriority]
    );
  }

  /** @param {string} id */
  async deleteRow(id) {
    await this._pool.query(
      'DELETE FROM pq_elements WHERE id = $1',
      [id]
    );
  }

  /** Release the underlying pg pool (call when done with the queue). */
  async close() {
    await this._pool.end();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PriorityQueue
// ─────────────────────────────────────────────────────────────────────────────

class PriorityQueue {
  /**
   * @param {string|object} connectionConfig
   *   A DATABASE_URL string or a pg Pool config object.
   *   Pass null / undefined to create a memory-only queue (no persistence).
   */
  constructor(connectionConfig = null) {
    this._heap  = new MinMaxHeap();
    this._store = connectionConfig ? new PostgresStore(connectionConfig) : null;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Load all persisted elements from Postgres and rebuild the heap.
   * Must be called once before using the queue in persistence mode.
   * No-op (resolves immediately) when running in memory-only mode.
   *
   * @returns {Promise<void>}
   */
  async load() {
    if (!this._store) return;
    const rows = await this._store.load();
    this._heap.loadAll(rows);
  }

  /**
   * Release database connections.
   * Call this when your process is shutting down.
   *
   * @returns {Promise<void>}
   */
  async close() {
    if (this._store) await this._store.close();
  }

  // ── Core operations ───────────────────────────────────────────────────────

  /**
   * Insert a new element.
   *
   * @param {number} priority  – Lower number = higher urgency (min-heap semantics).
   * @param {*}      value     – Any JSON-serialisable payload.
   * @param {string} [id]      – Optional stable ID; a UUID is generated if omitted.
   * @returns {Promise<{ id: string, priority: number, value: * }>}
   */
  async insert(priority, value, id = randomUUID()) {
    if (typeof priority !== 'number' || !isFinite(priority)) {
      throw new TypeError(`priority must be a finite number; got ${priority}`);
    }
    const element = this._heap.insert(id, priority, value);
    if (this._store) await this._store.insertRow(id, priority, value);
    return element;
  }

  /**
   * Remove and return the minimum-priority element.
   *
   * @returns {Promise<{ id: string, priority: number, value: * }|null>}
   */
  async extract_min() {
    const element = this._heap.extractMin();
    if (element && this._store) await this._store.deleteRow(element.id);
    return element;
  }

  /**
   * Remove and return the maximum-priority element.
   *
   * @returns {Promise<{ id: string, priority: number, value: * }|null>}
   */
  async extract_max() {
    const element = this._heap.extractMax();
    if (element && this._store) await this._store.deleteRow(element.id);
    return element;
  }

  /**
   * Read the minimum-priority element without removing it.
   *
   * @returns {Promise<{ id: string, priority: number, value: * }|null>}
   */
  async peek_min() {
    return this._heap.peekMin();
  }

  /**
   * Read the maximum-priority element without removing it.
   *
   * @returns {Promise<{ id: string, priority: number, value: * }|null>}
   */
  async peek_max() {
    return this._heap.peekMax();
  }

  /**
   * Peek at both extremes in one call.
   *
   * @returns {Promise<{ min: object|null, max: object|null }>}
   */
  async peek() {
    return { min: this._heap.peekMin(), max: this._heap.peekMax() };
  }

  /**
   * Change the priority of an existing element.
   *
   * @param {string} id          – The element's stable UUID.
   * @param {number} newPriority
   * @returns {Promise<{ id: string, priority: number, value: * }|null>}
   *   The updated element, or null if the id was not found.
   */
  async update(id, newPriority) {
    if (typeof newPriority !== 'number' || !isFinite(newPriority)) {
      throw new TypeError(`newPriority must be a finite number; got ${newPriority}`);
    }
    const element = this._heap.updatePriority(id, newPriority);
    if (element && this._store) await this._store.updateRow(id, newPriority);
    return element;
  }

  /**
   * Remove an element by its id.
   *
   * @param {string} id
   * @returns {Promise<{ id: string, priority: number, value: * }|null>}
   *   The removed element, or null if the id was not found.
   */
  async delete(id) {
    const element = this._heap.remove(id);
    if (element && this._store) await this._store.deleteRow(id);
    return element;
  }

  /**
   * @returns {Promise<boolean>}
   */
  async is_empty() {
    return this._heap.isEmpty();
  }

  /**
   * @returns {Promise<number>}
   */
  async size() {
    return this._heap.size;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Exports
// ─────────────────────────────────────────────────────────────────────────────

module.exports = { PriorityQueue };
// Also export internals for unit-testing convenience
module.exports._internals = { MinMaxHeap, PostgresStore };
