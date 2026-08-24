# Design Notes — persistent-priority-queue

Rationale, trade-offs, and real-world context behind every significant
decision in this module. Read this alongside the source to understand *why*,
not just *what*.

---

## 1 · Why a min-max heap instead of two separate heaps?

The naïve approach to supporting both `extract_min` and `extract_max` is to
maintain two heaps side-by-side — a min-heap and a max-heap — and keep them
synchronised with a shared element map. That works, but it:

- Doubles memory usage (two full copies of every element's heap node)
- Complicates synchronisation (every mutation touches two heaps and a
  cross-reference map, tripling the number of index-map updates per operation)
- Creates subtle correctness bugs when the two heaps drift out of sync
  (e.g. after an update that only partially propagates)

The **min-max heap** (Atkinson et al., 1986) solves this with a single array:

```
Level 0 (min): root holds the global minimum
Level 1 (max): children of root hold the two candidates for global maximum
Level 2 (min): grandchildren — local minimums
…
```

Odd levels are max-levels; even levels are min-levels. Every node on a
min-level is ≤ all its descendants; every node on a max-level is ≥ all its
descendants. This gives:

| Operation      | Complexity |
|----------------|------------|
| peek-min       | O(1)       |
| peek-max       | O(1)       |
| insert         | O(log n)   |
| extract-min    | O(log n)   |
| extract-max    | O(log n)   |
| update         | O(log n)   |
| delete by id   | O(log n)   |

All with a single contiguous array and no duplication.

---

## 2 · The id → index map: enabling O(log n) update and delete

A standard heap has no way to find an arbitrary element faster than O(n)
linear scan. That makes `update(id, newPriority)` and `delete(id)` O(n log n)
— intolerably slow for a data structure intended for real-time scheduling.

The fix is a **`Map<id, heapIndex>`** maintained in lockstep with the heap
array. Every `_swap(i, j)` call updates both map entries atomically:

```js
_swap(i, j) {
  const hi = this._heap[i];
  const hj = this._heap[j];
  this._heap[i] = hj;
  this._heap[j] = hi;
  this._indexMap.set(hj.id, i);  // ← both updated
  this._indexMap.set(hi.id, j);  // ← same swap
}
```

With this map:

- `update(id, p)`: look up index in O(1), then push-up + push-down in O(log n)
- `delete(id)`: look up index in O(1), swap with last, pop, restore heap O(log n)
- Total: O(log n) instead of O(n log n)

The map also enables crash-safe identity: the caller's `id` is the stable
identifier across runs; heap array positions are ephemeral implementation
details that the caller never sees.

---

## 3 · Write-through persistence strategy

Every mutating heap operation is immediately followed by a Postgres write:

```
insert(priority, value)
  1. heap.insert(id, priority, value)   ← in-memory, fast
  2. store.insertRow(id, priority, value) ← async, awaited
```

**Why "write-through" and not "write-behind" (fire-and-forget)?**

Write-behind is tempting for throughput — you return to the caller
immediately and let the DB write happen in the background. The problem is:

- A crash between the heap mutation and the DB write leaves the DB in an
  inconsistent state; on restart, `load()` will reconstruct the wrong queue.
- Concurrent mutations can interleave with inflight writes, so the order of
  DB operations may not match the order of heap mutations.

Write-through (await every DB call) trades a small latency increase for
**strong durability**: after `await pq.insert(...)` returns, the row is
committed. A crash mid-flight will at worst leave one uncommitted transaction
that Postgres rolls back, and `load()` on restart gives a correct heap.

**For high-throughput use cases**, wrap batches of mutations in a single Postgres
transaction or use `COPY` for bulk loads — but that optimisation is left to
the caller because it requires application-specific knowledge of which batches
are atomic.

---

## 4 · Why store logical elements, not heap positions?

The DB stores `(id, priority, value)` — the *logical* content of each queue
entry. It does **not** store the heap array index.

Heap positions are ephemeral: every insert, extract, update, or delete
reshuffles the internal array. Persisting positions would mean a DB update on
every swap — O(log n) DB writes per operation instead of one. More
importantly, the positions are meaningless after any structural change, so
reconstructing the heap from stored positions would give a corrupt structure.

On `load()`, we fetch all rows ordered by priority (optional — the sort is
just a hint for debugging), then run Floyd's O(n) heapify to rebuild the
heap correctly from scratch. This is always safe regardless of what reshuffling
happened before the last process exit.

---

## 5 · Async all the way down: the public API decision

The public `PriorityQueue` API is fully async even for operations that only
touch the in-memory heap (e.g. `peek_min`, `is_empty`). Two reasons:

1. **Consistency**: If some operations return Promises and others don't, callers
   must constantly check whether to `await`. A uniform async API eliminates
   that cognitive overhead.
2. **Future flexibility**: If you later add read-through caching, lazy loading,
   or remote heap delegation, the interface does not change.

The cost is trivial: `async` functions that don't actually `await` anything
resolve their Promise synchronously in the same microtask tick.

---

## 6 · The `_internals` export

```js
module.exports._internals = { MinMaxHeap, PostgresStore };
```

`MinMaxHeap` is exported so the test suite can exercise it directly without
the async wrapper layer. This allows synchronous property-based assertions
(`assertHeapProperty`) that are much easier to write against the raw heap.

`PostgresStore` is exported so integration tests can mock or spy on DB calls
without importing the full `pg` driver.

In production code, consumers should only use `PriorityQueue` from
`module.exports`.

---

## 7 · Real-world use cases

### Operating system / embedded schedulers
Priority queues are the core data structure inside O/S process schedulers
(both CFS and RT schedulers in Linux). Persistence is useful for preserving
task deadlines across daemon restarts.

### Bandwidth / QoS management
Network routers maintain per-flow priority queues (weighted fair queuing).
Flows with time-sensitive data (VoIP, video) get lower numeric priorities
and are therefore dequeued first. Postgres persistence allows audit logs and
traffic shaping policies that survive device reboots.

### Distributed task queues
Job runners (Celery, BullMQ, Temporal) use priority queues to decide which
task to execute next. A Postgres-backed queue guarantees that no task is lost
if the worker process crashes before acknowledgement.

### A\* and Dijkstra's algorithm
Both graph-search algorithms rely on a min-priority queue of (cost, node) pairs.
For very large graphs that don't fit in RAM, a Postgres-backed queue with
`CLUSTER`-ing on `priority` can serve as the open set, trading speed for
unlimited capacity.

### Huffman encoding
Huffman tree construction requires repeated extract-min. The min-max heap
gives you the same O(log n) extract but also lets you inspect the *maximum*
frequency symbol in O(1) — useful for adaptive coding schemes.

### Real-time bidding / auction systems
Advertisers bid with numeric CPM values. A max-priority queue selects the
highest bidder per impression; persistence ensures bids survive server
restarts and can be audited.

---

## 8 · Common mistakes and interview angles

### Mistake: storing heap positions in the DB
Leads to O(log n) DB writes per swap and a corrupt heap on reload.
Fix: store only logical `(id, priority, value)`.

### Mistake: forgetting to update `indexMap` on every swap
The `id → index` map must be updated atomically with the swap, or you get
stale lookups and either wrong elements returned or out-of-bounds accesses.

### Mistake: fire-and-forget Postgres writes
Looks faster but breaks crash-recovery guarantees. The queue in memory
diverges from the DB under any non-trivial workload.

### Interview angle: "Why not just sort the array each time?"
O(n log n) per operation vs O(log n). For n=1 000 000 tasks that's the
difference between ~20 million operations and ~20 operations per enqueue.

### Interview angle: "How does this compare to a Fibonacci heap?"
Fibonacci heap gives O(1) amortised insert and decrease-key (vs O(log n)
here) at the cost of much higher constant factors, complex implementation,
and poor cache behaviour. Min-max heap is simpler and faster in practice
for n < 10 000 000.

### Interview angle: "What happens to pending writes on crash?"
Write-through: the crash either happens before the `await` (DB not written —
heap operation is also rolled back on restart via `load()`), or after (both
committed). Postgres's WAL ensures partial writes to the DB are not visible.
There is no window where the heap and DB are permanently out of sync.
