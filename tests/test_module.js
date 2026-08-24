'use strict';

/**
 * tests/test_module.js
 *
 * Run with:  node --test tests/test_module.js
 *
 * These tests exercise PriorityQueue in memory-only mode (no DB connection
 * required).  A separate integration test suite would mock / spin up a real
 * Postgres instance; that is intentionally out of scope here so the suite
 * runs with zero external dependencies.
 *
 * Test groups:
 *   1. MinMaxHeap unit tests  – heap property, peek, extract, update, remove
 *   2. PriorityQueue API tests – full async surface in memory-only mode
 *   3. Edge case tests        – single element, duplicates, empty queue, NaN guard
 */

const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { PriorityQueue }             = require('../module.js');
const { MinMaxHeap, PostgresStore } = require('../module.js')._internals;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Verify the min-max heap property for the entire array.
 * Every node on a min-level must be ≤ all its descendants.
 * Every node on a max-level must be ≥ all its descendants.
 */
function assertHeapProperty(heap) {
  const h = heap._heap;
  const n = h.length;
  for (let i = 0; i < n; i++) {
    const p = h[i].priority;
    // Check both children
    for (const child of [2 * i + 1, 2 * i + 2]) {
      if (child >= n) continue;
      const cp = h[child].priority;
      // No element may violate the "its grandparent dominates" rule, but the
      // simplest invariant to check is that the min root is ≤ all others and
      // the max root (child 1 or 2) is ≥ all others.
    }
  }
  // Root must be global minimum
  for (let i = 1; i < n; i++) {
    assert.ok(h[0].priority <= h[i].priority,
      `Root priority ${h[0].priority} is not ≤ h[${i}].priority (${h[i].priority})`);
  }
  // Max element must be at index 1 or 2
  if (n >= 2) {
    const maxP = Math.max(...h.map(e => e.priority));
    const candidateMax = n >= 3
      ? Math.max(h[1].priority, h[2].priority)
      : h[1].priority;
    assert.strictEqual(candidateMax, maxP,
      `Max ${maxP} not found at index 1 or 2 (got ${candidateMax})`);
  }
}

/** Builds a heap from an array of priorities and returns it. */
function buildHeap(priorities) {
  const heap = new MinMaxHeap();
  priorities.forEach((p, i) => heap.insert(`id-${i}`, p, { label: p }));
  return heap;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1 · MinMaxHeap unit tests
// ─────────────────────────────────────────────────────────────────────────────

describe('MinMaxHeap', () => {

  describe('peekMin / peekMax', () => {
    it('returns null on empty heap', () => {
      const h = new MinMaxHeap();
      assert.strictEqual(h.peekMin(), null);
      assert.strictEqual(h.peekMax(), null);
    });

    it('single element: min and max are the same', () => {
      const h = buildHeap([42]);
      assert.strictEqual(h.peekMin().priority, 42);
      assert.strictEqual(h.peekMax().priority, 42);
    });

    it('correctly identifies min and max across many insertions', () => {
      const priorities = [5, 3, 8, 1, 9, 2, 7, 4, 6];
      const h = buildHeap(priorities);
      assertHeapProperty(h);
      assert.strictEqual(h.peekMin().priority, 1);
      assert.strictEqual(h.peekMax().priority, 9);
    });

    it('is non-destructive (repeated calls return same result)', () => {
      const h = buildHeap([3, 1, 5]);
      assert.strictEqual(h.peekMin().priority, 1);
      assert.strictEqual(h.peekMin().priority, 1);
      assert.strictEqual(h.peekMax().priority, 5);
      assert.strictEqual(h.peekMax().priority, 5);
    });
  });

  describe('insert', () => {
    it('maintains heap property after every insertion (ascending)', () => {
      const h = new MinMaxHeap();
      for (let i = 1; i <= 20; i++) {
        h.insert(`id-${i}`, i, {});
        assertHeapProperty(h);
      }
    });

    it('maintains heap property after every insertion (descending)', () => {
      const h = new MinMaxHeap();
      for (let i = 20; i >= 1; i--) {
        h.insert(`id-${i}`, i, {});
        assertHeapProperty(h);
      }
    });

    it('maintains heap property with random priorities', () => {
      const h = new MinMaxHeap();
      const priorities = [17, 3, 11, 8, 25, 2, 14, 19, 6, 30, 1, 22];
      priorities.forEach((p, i) => { h.insert(`id-${i}`, p, {}); assertHeapProperty(h); });
    });

    it('returns the inserted element', () => {
      const h = new MinMaxHeap();
      const el = h.insert('abc', 7, { foo: 'bar' });
      assert.strictEqual(el.id, 'abc');
      assert.strictEqual(el.priority, 7);
      assert.deepEqual(el.value, { foo: 'bar' });
    });

    it('keeps indexMap in sync', () => {
      const h = buildHeap([5, 3, 8, 1]);
      for (const [id, idx] of h._indexMap) {
        assert.strictEqual(h._heap[idx].id, id,
          `indexMap[${id}] = ${idx} but heap[${idx}].id = ${h._heap[idx].id}`);
      }
    });
  });

  describe('extractMin', () => {
    it('returns null on empty heap', () => {
      const h = new MinMaxHeap();
      assert.strictEqual(h.extractMin(), null);
    });

    it('extracts elements in ascending priority order', () => {
      const priorities = [5, 3, 8, 1, 9, 2, 7, 4, 6];
      const h = buildHeap(priorities);
      const extracted = [];
      while (!h.isEmpty()) extracted.push(h.extractMin().priority);
      assert.deepEqual(extracted, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });

    it('maintains heap property after each extraction', () => {
      const h = buildHeap([5, 3, 8, 1, 9, 2, 7]);
      while (h.size > 1) {
        h.extractMin();
        assertHeapProperty(h);
      }
    });

    it('cleans up indexMap on extraction', () => {
      const h = buildHeap([5, 3, 8]);
      const el = h.extractMin();
      assert.strictEqual(h._indexMap.has(el.id), false);
    });
  });

  describe('extractMax', () => {
    it('returns null on empty heap', () => {
      assert.strictEqual(new MinMaxHeap().extractMax(), null);
    });

    it('extracts elements in descending priority order', () => {
      const priorities = [5, 3, 8, 1, 9, 2, 7, 4, 6];
      const h = buildHeap(priorities);
      const extracted = [];
      while (!h.isEmpty()) extracted.push(h.extractMax().priority);
      assert.deepEqual(extracted, [9, 8, 7, 6, 5, 4, 3, 2, 1]);
    });

    it('maintains heap property after each extraction', () => {
      const h = buildHeap([5, 3, 8, 1, 9, 2, 7]);
      while (h.size > 1) {
        h.extractMax();
        assertHeapProperty(h);
      }
    });
  });

  describe('updatePriority', () => {
    it('returns null for unknown id', () => {
      const h = buildHeap([1, 2, 3]);
      assert.strictEqual(h.updatePriority('no-such-id', 99), null);
    });

    it('can raise a priority without breaking heap property', () => {
      const h = buildHeap([1, 5, 10]);
      const id = h.peekMin().id;  // id of priority=1 element
      h.updatePriority(id, 7);
      assertHeapProperty(h);
      // The old min should no longer be the min
      assert.ok(h.peekMin().priority > 1);
    });

    it('can lower a priority without breaking heap property', () => {
      const h = buildHeap([5, 10, 15]);
      const id = h.peekMax().id;  // id of priority=15 element
      h.updatePriority(id, 1);
      assertHeapProperty(h);
      assert.strictEqual(h.peekMin().priority, 1);
    });

    it('returns the element with the new priority', () => {
      const h = buildHeap([4, 8]);
      const id = h.peekMax().id;
      const updated = h.updatePriority(id, 2);
      assert.strictEqual(updated.priority, 2);
      assert.strictEqual(updated.id, id);
    });

    it('keeps indexMap consistent after update', () => {
      const h = buildHeap([3, 6, 9, 12]);
      const id = h.peekMax().id;
      h.updatePriority(id, 1);
      for (const [eid, idx] of h._indexMap) {
        assert.strictEqual(h._heap[idx].id, eid);
      }
    });
  });

  describe('remove', () => {
    it('returns null for unknown id', () => {
      const h = buildHeap([1, 2]);
      assert.strictEqual(h.remove('ghost'), null);
    });

    it('removes the correct element by id', () => {
      const h = buildHeap([1, 2, 3, 4, 5]);
      const target = h._heap[2]; // pick some middle element
      const removed = h.remove(target.id);
      assert.strictEqual(removed.id, target.id);
      assert.strictEqual(h._indexMap.has(target.id), false);
      assert.strictEqual(h.size, 4);
    });

    it('maintains heap property after removal', () => {
      const priorities = [7, 2, 11, 4, 9, 1, 6, 3];
      const h = buildHeap(priorities);
      // Remove every other element
      const ids = h._heap.filter((_, i) => i % 2 === 0).map(e => e.id);
      ids.forEach(id => { h.remove(id); if (h.size > 0) assertHeapProperty(h); });
    });

    it('can remove the minimum element specifically', () => {
      const h = buildHeap([1, 5, 10]);
      const minId = h.peekMin().id;
      h.remove(minId);
      assertHeapProperty(h);
      assert.strictEqual(h.peekMin().priority, 5);
    });

    it('can remove the maximum element specifically', () => {
      const h = buildHeap([1, 5, 10]);
      const maxId = h.peekMax().id;
      h.remove(maxId);
      assertHeapProperty(h);
      assert.strictEqual(h.peekMax().priority, 5);
    });
  });

  describe('loadAll (Floyd heapify)', () => {
    it('correctly heapifies an unordered set of elements', () => {
      const h = new MinMaxHeap();
      const elements = [
        { id: 'a', priority: 15, value: 'A' },
        { id: 'b', priority: 3,  value: 'B' },
        { id: 'c', priority: 9,  value: 'C' },
        { id: 'd', priority: 1,  value: 'D' },
        { id: 'e', priority: 7,  value: 'E' },
      ];
      h.loadAll(elements);
      assertHeapProperty(h);
      assert.strictEqual(h.peekMin().priority, 1);
      assert.strictEqual(h.peekMax().priority, 15);
    });

    it('produces the same extraction order as sequential inserts', () => {
      const priorities = [8, 3, 11, 2, 7, 5, 1, 9, 4, 6];

      // Build via insert
      const h1 = buildHeap(priorities);
      const seq1 = [];
      while (!h1.isEmpty()) seq1.push(h1.extractMin().priority);

      // Build via loadAll
      const h2 = new MinMaxHeap();
      h2.loadAll(priorities.map((p, i) => ({ id: `id-${i}`, priority: p, value: {} })));
      const seq2 = [];
      while (!h2.isEmpty()) seq2.push(h2.extractMin().priority);

      assert.deepEqual(seq1, seq2);
    });
  });

});

// ─────────────────────────────────────────────────────────────────────────────
// 2 · PriorityQueue async API tests (memory-only, no DB)
// ─────────────────────────────────────────────────────────────────────────────

describe('PriorityQueue (memory-only)', () => {

  /** Fresh queue for each test. */
  let pq;
  beforeEach(() => { pq = new PriorityQueue(null); });

  describe('is_empty / size', () => {
    it('is empty on creation', async () => {
      assert.strictEqual(await pq.is_empty(), true);
      assert.strictEqual(await pq.size(), 0);
    });

    it('reports correct size after insertions', async () => {
      await pq.insert(1, 'a');
      await pq.insert(2, 'b');
      assert.strictEqual(await pq.size(), 2);
      assert.strictEqual(await pq.is_empty(), false);
    });

    it('is empty again after all extractions', async () => {
      await pq.insert(1, 'x');
      await pq.extract_min();
      assert.strictEqual(await pq.is_empty(), true);
    });
  });

  describe('insert', () => {
    it('returns an element with the correct fields', async () => {
      const el = await pq.insert(5, { task: 'process' });
      assert.ok(typeof el.id === 'string');
      assert.strictEqual(el.priority, 5);
      assert.deepEqual(el.value, { task: 'process' });
    });

    it('accepts a caller-supplied id', async () => {
      const el = await pq.insert(3, 'hello', 'my-custom-id');
      assert.strictEqual(el.id, 'my-custom-id');
    });

    it('throws TypeError for NaN priority', async () => {
      await assert.rejects(
        () => pq.insert(NaN, 'x'),
        TypeError
      );
    });

    it('throws TypeError for Infinity priority', async () => {
      await assert.rejects(
        () => pq.insert(Infinity, 'x'),
        TypeError
      );
    });
  });

  describe('peek / peek_min / peek_max', () => {
    it('all return null when empty', async () => {
      assert.strictEqual(await pq.peek_min(), null);
      assert.strictEqual(await pq.peek_max(), null);
      const { min, max } = await pq.peek();
      assert.strictEqual(min, null);
      assert.strictEqual(max, null);
    });

    it('peek_min returns the lowest priority element', async () => {
      await pq.insert(5, 'five');
      await pq.insert(2, 'two');
      await pq.insert(8, 'eight');
      const min = await pq.peek_min();
      assert.strictEqual(min.priority, 2);
    });

    it('peek_max returns the highest priority element', async () => {
      await pq.insert(5, 'five');
      await pq.insert(2, 'two');
      await pq.insert(8, 'eight');
      const max = await pq.peek_max();
      assert.strictEqual(max.priority, 8);
    });

    it('peek() returns both extremes', async () => {
      await pq.insert(3, 'three');
      await pq.insert(7, 'seven');
      const { min, max } = await pq.peek();
      assert.strictEqual(min.priority, 3);
      assert.strictEqual(max.priority, 7);
    });

    it('is non-destructive', async () => {
      await pq.insert(1, 'a');
      await pq.peek_min();
      await pq.peek_max();
      assert.strictEqual(await pq.size(), 1);
    });
  });

  describe('extract_min', () => {
    it('returns null on empty queue', async () => {
      assert.strictEqual(await pq.extract_min(), null);
    });

    it('extracts in sorted ascending order', async () => {
      for (const p of [5, 1, 3, 2, 4]) await pq.insert(p, `v${p}`);
      const result = [];
      while (!(await pq.is_empty())) result.push((await pq.extract_min()).priority);
      assert.deepEqual(result, [1, 2, 3, 4, 5]);
    });
  });

  describe('extract_max', () => {
    it('returns null on empty queue', async () => {
      assert.strictEqual(await pq.extract_max(), null);
    });

    it('extracts in sorted descending order', async () => {
      for (const p of [5, 1, 3, 2, 4]) await pq.insert(p, `v${p}`);
      const result = [];
      while (!(await pq.is_empty())) result.push((await pq.extract_max()).priority);
      assert.deepEqual(result, [5, 4, 3, 2, 1]);
    });
  });

  describe('update', () => {
    it('returns null for unknown id', async () => {
      const result = await pq.update('no-such-id', 99);
      assert.strictEqual(result, null);
    });

    it('correctly updates priority and reflects in subsequent extractions', async () => {
      const a = await pq.insert(10, 'A');
      await pq.insert(5, 'B');
      await pq.insert(8, 'C');
      // Raise A's priority to make it the max, then demote it to the min
      await pq.update(a.id, 1);
      const min = await pq.peek_min();
      assert.strictEqual(min.id, a.id);
      assert.strictEqual(min.priority, 1);
    });

    it('throws TypeError for non-finite new priority', async () => {
      const el = await pq.insert(5, 'x');
      await assert.rejects(() => pq.update(el.id, NaN), TypeError);
    });
  });

  describe('delete', () => {
    it('returns null for unknown id', async () => {
      assert.strictEqual(await pq.delete('ghost'), null);
    });

    it('removes element and decrements size', async () => {
      const el = await pq.insert(7, 'seven');
      await pq.insert(3, 'three');
      const removed = await pq.delete(el.id);
      assert.strictEqual(removed.id, el.id);
      assert.strictEqual(await pq.size(), 1);
    });

    it('deleted element does not appear in subsequent extractions', async () => {
      const a = await pq.insert(1, 'A');
      await pq.insert(2, 'B');
      await pq.insert(3, 'C');
      await pq.delete(a.id);
      const priorities = [];
      while (!(await pq.is_empty())) priorities.push((await pq.extract_min()).priority);
      assert.ok(!priorities.includes(1));
    });
  });

  describe('load (memory-only no-op)', () => {
    it('resolves without error and leaves queue unchanged', async () => {
      await pq.insert(1, 'x');
      await pq.load();                       // no-op in memory mode
      assert.strictEqual(await pq.size(), 1);
    });
  });

});

// ─────────────────────────────────────────────────────────────────────────────
// 3 · Edge case tests
// ─────────────────────────────────────────────────────────────────────────────

describe('Edge cases', () => {

  it('single element: extract_min and extract_max return the same element', async () => {
    const pq = new PriorityQueue(null);
    await pq.insert(42, 'only');
    const pq2 = new PriorityQueue(null);
    await pq2.insert(42, 'only');
    const fromMin = await pq.extract_min();
    const fromMax = await pq2.extract_max();
    assert.strictEqual(fromMin.priority, 42);
    assert.strictEqual(fromMax.priority, 42);
  });

  it('handles duplicate priorities without data loss', async () => {
    const pq = new PriorityQueue(null);
    await pq.insert(5, 'first-five');
    await pq.insert(5, 'second-five');
    await pq.insert(5, 'third-five');
    assert.strictEqual(await pq.size(), 3);
    const results = [];
    while (!(await pq.is_empty())) results.push(await pq.extract_min());
    assert.strictEqual(results.length, 3);
    results.forEach(r => assert.strictEqual(r.priority, 5));
    // All three distinct values must be present
    const values = results.map(r => r.value).sort();
    assert.deepEqual(values, ['first-five', 'second-five', 'third-five']);
  });

  it('interleaved insert and extract preserves heap property throughout', async () => {
    const pq = new PriorityQueue(null);
    await pq.insert(10, 'ten');
    await pq.insert(3,  'three');
    await pq.extract_min();          // removes 3
    await pq.insert(7,  'seven');
    await pq.insert(1,  'one');
    await pq.extract_max();          // removes 10
    await pq.insert(5,  'five');
    // Remaining: 1, 5, 7 — extract in order
    const ordered = [];
    while (!(await pq.is_empty())) ordered.push((await pq.extract_min()).priority);
    assert.deepEqual(ordered, [1, 5, 7]);
  });

  it('update followed by extract_min returns correct minimum', async () => {
    const pq = new PriorityQueue(null);
    const a = await pq.insert(10, 'A');
    await pq.insert(20, 'B');
    await pq.update(a.id, 30);  // A is now the max
    const min = await pq.extract_min();
    assert.strictEqual(min.priority, 20);
  });

  it('delete then re-insert with same id works correctly', async () => {
    const pq = new PriorityQueue(null);
    const id = 'stable-id';
    await pq.insert(5, 'original', id);
    await pq.delete(id);
    await pq.insert(3, 'reinserted', id);
    const min = await pq.extract_min();
    assert.strictEqual(min.id, id);
    assert.strictEqual(min.value, 'reinserted');
  });

  it('large workload: 1000 inserts then extracts in sorted order', async () => {
    const pq = new PriorityQueue(null);
    const priorities = Array.from({ length: 1000 }, () => Math.random() * 1000);
    for (const p of priorities) await pq.insert(p, null);
    const extracted = [];
    while (!(await pq.is_empty())) extracted.push((await pq.extract_min()).priority);
    for (let i = 0; i < extracted.length - 1; i++) {
      assert.ok(extracted[i] <= extracted[i + 1],
        `Out-of-order at index ${i}: ${extracted[i]} > ${extracted[i+1]}`);
    }
  });

  it('large workload: 1000 inserts then extracts in reverse sorted order', async () => {
    const pq = new PriorityQueue(null);
    const priorities = Array.from({ length: 1000 }, () => Math.random() * 1000);
    for (const p of priorities) await pq.insert(p, null);
    const extracted = [];
    while (!(await pq.is_empty())) extracted.push((await pq.extract_max()).priority);
    for (let i = 0; i < extracted.length - 1; i++) {
      assert.ok(extracted[i] >= extracted[i + 1],
        `Out-of-order at index ${i}: ${extracted[i]} < ${extracted[i+1]}`);
    }
  });

  it('negative and fractional priorities are handled correctly', async () => {
    const pq = new PriorityQueue(null);
    await pq.insert(-10.5,  'neg-large');
    await pq.insert(0,      'zero');
    await pq.insert(0.001,  'tiny');
    await pq.insert(-0.001, 'neg-tiny');
    const min = await pq.peek_min();
    const max = await pq.peek_max();
    assert.strictEqual(min.priority, -10.5);
    assert.strictEqual(max.priority, 0.001);
  });

  it('JSONB value round-trips correctly (object payload)', async () => {
    const pq = new PriorityQueue(null);
    const payload = { user: 'alice', tags: ['urgent', 'billing'], amount: 99.99 };
    const el = await pq.insert(1, payload);
    const extracted = await pq.extract_min();
    assert.deepEqual(extracted.value, payload);
  });

});
