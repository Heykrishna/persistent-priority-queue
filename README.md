# persistent-priority-queue

A **min-max priority queue** backed by PostgreSQL.

- O(1) peek at both the minimum **and** maximum element simultaneously
- O(log n) insert, extract-min, extract-max, update, delete
- Survives process crashes — the heap is rebuilt from Postgres on startup
- Works as a plain in-memory queue too (pass `null` as the connection config)
- Zero runtime dependencies beyond `pg` and `dotenv`

---

## Table of Contents

1. [Requirements](#requirements)
2. [Installation](#installation)
3. [Database Setup](#database-setup)
4. [Configuration](#configuration)
5. [Usage](#usage)
6. [API Reference](#api-reference)
7. [Running the Tests](#running-the-tests)
8. [Design Notes](#design-notes)

---

## Requirements

| Dependency | Version  |
|------------|----------|
| Node.js    | ≥ 18.0.0 |
| PostgreSQL  | ≥ 12     |

---

## Installation

```bash
npm install
```

---

## Database Setup

Create the table once against your target database:

```bash
psql "$DATABASE_URL" -f db/schema.sql
```

Or open `psql` manually and `\i db/schema.sql`.

The script is idempotent (`CREATE TABLE IF NOT EXISTS`) so it is safe to re-run.

---

## Configuration

Copy the example env file and fill in your credentials:

```bash
cp .env.example .env
# then edit .env:
DATABASE_URL=postgres://user:password@localhost:5432/mydb
```

The queue reads `process.env.DATABASE_URL` automatically when you `require`
the module, thanks to `dotenv`. You can also pass a connection config object
directly to the constructor (see [API Reference](#api-reference)).

---

## Usage

```js
const { PriorityQueue } = require('./module.js');

async function main() {
  // Pass a connection string (or pg Pool config object) for persistence.
  // Pass null for an in-memory-only queue.
  const pq = new PriorityQueue(process.env.DATABASE_URL);

  // Recover any elements persisted from a previous run
  await pq.load();

  // Insert  ─  lower number = higher urgency
  const task = await pq.insert(1, { description: 'Fix critical bug', assignee: 'alice' });
  console.log('Inserted:', task.id);

  await pq.insert(5, { description: 'Update docs' });
  await pq.insert(3, { description: 'Review PR', assignee: 'bob' });

  // Non-destructive peek
  const { min, max } = await pq.peek();
  console.log('Highest urgency:', min.value.description); // Fix critical bug
  console.log('Lowest urgency:', max.value.description);  // Update docs

  // Process highest-urgency item
  const urgent = await pq.extract_min();
  console.log('Processing:', urgent.value.description);

  // Reprioritise an existing element
  await pq.update(task.id, 10); // push it to low priority

  // Remove by id without extracting
  await pq.delete(task.id);

  // Always release the pool when done
  await pq.close();
}

main().catch(console.error);
```

---

## API Reference

All methods return `Promise`s. Awaiting them is always safe and recommended.

### `new PriorityQueue(connectionConfig)`

| Parameter          | Type              | Description                                         |
|--------------------|-------------------|-----------------------------------------------------|
| `connectionConfig` | `string \| object \| null` | A `DATABASE_URL` string, a [pg Pool config](https://node-postgres.com/apis/pool) object, or `null` for in-memory mode. |

---

### `pq.load()` → `Promise<void>`

Loads all rows from Postgres and rebuilds the heap using Floyd's O(n)
heapify algorithm. **Call once before using the queue in persistent mode.**
No-op in memory-only mode.

---

### `pq.close()` → `Promise<void>`

Drains and closes the underlying `pg` connection pool. Call when your
process is shutting down.

---

### `pq.insert(priority, value, [id])` → `Promise<element>`

| Parameter  | Type     | Description                                          |
|------------|----------|------------------------------------------------------|
| `priority` | `number` | Numeric priority. Lower = higher urgency.            |
| `value`    | `*`      | Any JSON-serialisable payload.                       |
| `id`       | `string` | Optional stable UUID. Auto-generated if omitted.     |

Returns `{ id, priority, value }`. Throws `TypeError` if `priority` is not a
finite number.

---

### `pq.extract_min()` → `Promise<element | null>`

Removes and returns the element with the **lowest** priority, or `null` if
the queue is empty.

---

### `pq.extract_max()` → `Promise<element | null>`

Removes and returns the element with the **highest** priority, or `null` if
the queue is empty.

---

### `pq.peek_min()` → `Promise<element | null>`

Returns the minimum-priority element **without removing it**.

---

### `pq.peek_max()` → `Promise<element | null>`

Returns the maximum-priority element **without removing it**.

---

### `pq.peek()` → `Promise<{ min: element | null, max: element | null }>`

Returns both extremes in one call. Non-destructive.

---

### `pq.update(id, newPriority)` → `Promise<element | null>`

Updates the priority of element `id`. Returns the updated element, or `null`
if `id` is not found. Throws `TypeError` if `newPriority` is not finite.

---

### `pq.delete(id)` → `Promise<element | null>`

Removes the element with the given `id` without needing to extract it first.
Returns the removed element, or `null` if not found.

---

### `pq.is_empty()` → `Promise<boolean>`

### `pq.size()` → `Promise<number>`

---

## Running the Tests

```bash
node --test tests/test_module.js
```

The test suite is self-contained — it exercises the heap and the full async
API in **memory-only** mode (no Postgres required). Covers:

- Heap property verification after every insert / extract / update / remove
- Ascending and descending extraction order
- `loadAll` (Floyd heapify) produces identical extraction order to sequential inserts
- Duplicate priorities without data loss
- Negative and fractional priorities
- Interleaved insert / extract sequences
- Large workloads (1 000 elements, random priorities)
- JSONB payload round-trips
- TypeError guards for invalid priorities

---

## Design Notes

See [NOTES.md](NOTES.md) for a deeper discussion of:

- Why a min-max heap instead of two separate heaps
- The `id → index` map and why it enables O(log n) update / delete
- The write-through persistence strategy and its crash-recovery guarantees
- Why logical elements (not heap positions) are stored in Postgres
- Real-world use cases (task schedulers, bandwidth management, A* search, etc.)
