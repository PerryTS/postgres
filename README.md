# @perryts/postgres

A pure-TypeScript Postgres driver that speaks the wire protocol directly —
no `libpq`, no native addons, no runtime FFI. It runs unchanged on
**Node.js**, **Bun**, and [**Perry**](https://github.com/PerryTS/perry),
where the same TypeScript source is **ahead-of-time compiled to a native
binary via LLVM** — giving you a real standalone executable that talks to
Postgres with no JS runtime attached.

> Perry is a TypeScript-to-native compiler: it lowers a strict subset of TS
> through LLVM into a statically-linked binary. `@perryts/postgres` is the
> reference driver used by [**Tusk**](https://github.com/TuskQuery) (the
> Perry-native Postgres GUI), and the showcase for Perry's systems
> capabilities — every socket read, TLS handshake, and crypto op goes
> through perry-stdlib rather than a Rust or C shim.

```bash
bun add @perryts/postgres
npm install @perryts/postgres
pnpm add @perryts/postgres
```

```ts
import { connect, sql } from '@perryts/postgres';

const conn = await connect('postgres://alice:secret@db.example.com:5432/myapp');

const { rows } = await conn.query<{ id: number; name: string }>(
  sql`SELECT id, name FROM users WHERE active = ${true}`
);
for (const user of rows) console.log(user.id, user.name);

await conn.close();
```

## Why another Postgres driver?

Most Node drivers wrap `libpq` or ship a platform-specific `.node` addon.
That's a non-starter for two use cases we care about:

1. **Compiling to a native binary with Perry.** Perry produces a
   statically-linked executable via LLVM; there is no Node runtime at
   execution time, so any driver that assumes V8 / N-API / `require('pg-native')`
   is unusable. `@perryts/postgres` uses only APIs that exist on both
   Perry's stdlib and Node core (`Buffer`, `net.Socket`, `crypto.*`,
   `tls.connect`), so the same TypeScript source runs on a JS runtime
   *and* compiles to a native binary.

2. **Driving a GUI** (Tusk). ORMs lose column metadata and coerce
   types for ergonomics. A database client has to render `numeric(30,8)`
   exactly, surface `attnum` / `tableOid` so users can edit-in-place, and
   expose `NOTICE`, `ParameterStatus`, backend PIDs, and structured
   `ErrorResponse` fields. This driver returns raw rows **plus** full
   column descriptors, and never silently coerces.

## Features

- **Wire protocol v3** — Postgres 13 through 18 in CI; the protocol
  itself has been stable since 7.4.
- **Authentication** — SCRAM-SHA-256, MD5, cleartext, trust.
- **TLS** — `sslmode=disable | require | verify-ca | verify-full`, mid-stream
  upgrade handled transparently on both Perry and Node.
- **Simple and extended query** — `Query`, `Parse` / `Bind` / `Execute` / `Sync`,
  portals, `Describe`.
- **20 type codecs** — integers, floats, `numeric` (precision-preserving
  `Decimal`), booleans, text family, `bytea`, `uuid`, `json`, `jsonb`,
  the full date/time family with microsecond precision, and 1-d arrays of
  any of the above — both text and binary formats.
- **Structured `PgError`** — every documented `ErrorResponse` field:
  SQLSTATE, position, detail, hint, schema/table/column/constraint.
- **Cancel protocol** — fresh socket + PID/secret handshake; the connection
  remains reusable afterwards.
- **Events** — `NOTICE`, `ParameterStatus`, `LISTEN` / `NOTIFY`.
- **Connection pool**, **transactions**, and a `sql` tagged-template helper.
- **libpq URLs and `PG*` env vars** — `DATABASE_URL`, `PGHOST`, `PGPORT`,
  `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGSSLMODE`, `PGAPPNAME`,
  `PGCONNECT_TIMEOUT` all work out of the box.
- **Zero native dependencies**. Pure TypeScript over `Buffer`, `node:net`,
  `node:tls`, and `node:crypto`. Nothing to rebuild per platform.
- **No lossy `numeric` coercion**. Values land in a `Decimal` wrapper that
  round-trips exact string form — none of the `9999999999.99 → 9999999999.989999`
  drift common to float-backed drivers.

## Runtime targets

| Runtime          | Status   | Notes                                                                                                                                 |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Perry** (AOT → native) ≥ 0.5.24 | supported | Same source, compiled via LLVM. TLS upgrade uses `socket.upgradeToTLS` from perry-stdlib. No JS runtime at execution time. Every built-in codec round-trips correctly (verified end-to-end against real Postgres via `examples/perry-smoke-codecs.ts`). |
| **Node.js ≥ 22** | supported | Uses `node:net`, `node:tls`, `node:crypto`, `Buffer`.                                                                                 |
| **Bun ≥ 1.3**    | supported | Fully works except a known Bun bug in `tls.connect({socket})` for in-place upgrade; the corresponding tests run on Node via `npm run test:tls:node`. |

The only API divergence across these runtimes is the mid-stream TLS upgrade.
It's isolated in [`src/transport/upgrade-tls.ts`](./src/transport/upgrade-tls.ts)
— a ~15-line feature-detect. Nothing else in the driver knows or cares
which runtime it's on.

## Quickstart

### Connecting

```ts
import { connect } from '@perryts/postgres';

// 1. libpq-format URL.
const conn = await connect('postgres://user:pw@host:5432/db?sslmode=verify-full');

// 2. Explicit options.
const conn = await connect({
  host: 'localhost',
  port: 5432,
  user: 'alice',
  database: 'myapp',
  password: 'secret',
  ssl: { mode: 'verify-full' },
  applicationName: 'tusk',
  connectTimeoutMs: 10_000,
});

// 3. URL with targeted overrides.
const conn = await connect({
  url: process.env.DATABASE_URL!,
  password: process.env.DB_PASSWORD, // overrides the URL's password
});

// 4. Bare options + env vars.
//    PGHOST / PGPORT / PGUSER / PGPASSWORD / PGDATABASE /
//    PGSSLMODE / PGAPPNAME / PGCONNECT_TIMEOUT fill in missing fields.
const conn = await connect({ user: 'alice' });
```

### Queries

```ts
// Simple query — any DDL / SET / multi-statement text.
await conn.query('CREATE TEMP TABLE t(id int, name text)');

// Parameterized — extended protocol.
const r = await conn.query<{ id: number; name: string | null }>(
  'SELECT id, name FROM users WHERE id = $1',
  [42]
);

// Tagged template — the typical app pattern.
import { sql } from '@perryts/postgres';

const id = 42;
const r = await conn.query(sql`
  SELECT id, name FROM users WHERE id = ${id}
`);

// Composable fragments.
const where = active ? sql`WHERE active` : sql``;
const r = await conn.query(sql`SELECT * FROM users ${where} LIMIT ${10}`);

// Dynamic identifiers. ONLY for caller-controlled values — never user input.
import { raw } from '@perryts/postgres';
await conn.query(sql`SELECT * FROM ${raw(tableName)} WHERE id = ${id}`);
```

### Result shape

```ts
const r = await conn.query('SELECT id, name FROM users');

r.rows;       // [{ id: 1, name: 'alice' }, ...]   ← decoded objects
r.rowsArray;  // [[1, 'alice'], ...]               ← decoded positional
r.rowsRaw;    // [[<Buffer>, <Buffer>], ...]       ← raw wire bytes (GUI-grade)
r.fields;     // [{ name, typeOid, formatCode, tableOid, attnum, typmod, ... }]
r.command;    // 'SELECT 2'
r.rowCount;   // 2
```

`r.rows` is the obvious shape for application code. `r.rowsRaw` is what
Tusk's grid uses when it wants to render bytes byte-for-byte without a
round-trip through `Buffer`.

### Type fidelity

| Postgres type                                         | TypeScript value                                                       |
| ----------------------------------------------------- | ---------------------------------------------------------------------- |
| `int2`, `int4`                                        | `number`                                                               |
| `int8`                                                | `bigint` — always. `int8` exceeds `Number.MAX_SAFE_INTEGER`.           |
| `float4`, `float8`                                    | `number` — `NaN`, `Infinity`, `-Infinity` all round-trip.              |
| `numeric`                                             | `Decimal` — string-backed; `.toString()`, `.toNumber()`. Exact.        |
| `bool`                                                | `boolean`                                                              |
| `text`, `varchar`, `bpchar`, `name`                   | `string`                                                               |
| `bytea`                                               | `Buffer` — both hex and legacy octal text formats decoded.             |
| `uuid`                                                | canonical lowercase string with dashes                                 |
| `json`, `jsonb`                                       | parsed JS value                                                        |
| `date`, `time`, `timetz`, `timestamp`, `timestamptz`, `interval` | typed objects with `.toString()`, `.toDate()`, microsecond fields      |
| 1-d arrays of any of the above                        | `Array<T>` with `null` for SQL NULLs                                   |

Perry-native caveat: wrapper types (`Decimal`, `PgDate`, `PgTime`,
`PgTimestamp`, `PgInterval`) decode correctly but `String(value)` /
`value.toString()` currently doesn't dispatch to the wrapper's
overridden method on Perry. Read the underlying field directly
(`v.value` for `PgDate`, `v.raw` on `PgTime` / `PgTimestamp` /
`PgInterval`, `v._s` for `Decimal`) — that's what
`examples/perry-smoke-codecs.ts` does. On Node and Bun, `toString()`
works as expected.

```ts
import { Decimal } from '@perryts/postgres';

const r = await conn.query('SELECT $1::numeric', ['99999999999999.99']);
r.rows[0]['?column?'] instanceof Decimal;  // true
String(r.rows[0]['?column?']);              // '99999999999999.99' — exact
```

### Transactions

```ts
const orderId = await conn.transaction(async (tx) => {
  await tx.query(sql`INSERT INTO orders (user_id) VALUES (${userId})`);
  const r = await tx.query(sql`SELECT currval('orders_id_seq') AS id`);
  return r.rows[0].id;
});
// COMMIT on resolve, ROLLBACK on throw.
```

### Connection pool

```ts
import { createPool } from '@perryts/postgres';

const pool = createPool({
  url: process.env.DATABASE_URL,
  max: 20,                  // default 10
  idleTimeoutMs: 30_000,    // close idle connections after 30s
  acquireTimeoutMs: 30_000, // wait at most 30s for a slot when full
});

// Acquire + query + release in one call.
const r = await pool.query(sql`SELECT now()`);

// Multi-statement — borrow the connection yourself.
await pool.withConnection(async (conn) => {
  await conn.query('SET search_path TO app');
  return conn.query('SELECT * FROM widgets');
});

// Pooled transaction.
await pool.transaction(async (tx) => {
  await tx.query(sql`UPDATE accounts SET balance = balance - ${amt} WHERE id = ${from}`);
  await tx.query(sql`UPDATE accounts SET balance = balance + ${amt} WHERE id = ${to}`);
});

pool.size();       // { total, idle, waiting }
await pool.end();
```

### Cancelling a long query

```ts
const long = conn.query('SELECT pg_sleep(60)');
setTimeout(() => conn.cancel(), 1000);

try {
  await long;
} catch (e) {
  // PgError with code '57014' (query_canceled).
  console.error(e.code, e.message);
}
// `conn` is reusable — ReadyForQuery restored.
```

### Errors

```ts
import { PgError } from '@perryts/postgres';

try {
  await conn.query('SELECT * FROM nope');
} catch (e) {
  if (e instanceof PgError) {
    e.code;        // '42P01'
    e.severity;    // 'ERROR'
    e.message;     // 'relation "nope" does not exist'
    e.position;    // '15'
    e.hint;        // ...
    e.detail;      // ...
    e.schema;      // table / column / constraint fields, etc.
  }
}
```

### Notices and notifications

```ts
conn.on('notice', (n) => console.warn(n.severity, n.message));
conn.on('parameter', (key, value) => console.log('PG set', key, '=', value));

await conn.query('LISTEN job_done');
conn.on('notification', (n) => {
  console.log('NOTIFY received on', n.channel, ':', n.payload);
});
```

### Custom type codecs

```ts
import { registerType } from '@perryts/postgres';

registerType<{ x: number; y: number }>(POINT_OID, {
  oid: POINT_OID,
  name: 'point',
  text: {
    decode(buf) {
      const [x, y] = buf.toString().slice(1, -1).split(',').map(Number);
      return { x: x, y: y };
    },
    encode(v) {
      return Buffer.from(`(${v.x},${v.y})`);
    },
  },
});
```

## Using it in place of `pg`

`@perryts/postgres/pg` has the API and the answers of
[node-postgres](https://node-postgres.com) (`pg` 8.x). Change the import; the
[guide to replacing `pg`](docs/replacing-pg.md) has the steps and what to check
first:

```ts
import { Pool } from '@perryts/postgres/pg';      // was: from 'pg'
import pg from '@perryts/postgres/pg';            // pg.Pool, pg.Client, pg.types
```

The main entry is unchanged: `Decimal`, `bigint` and the date classes stay as
described above. The `pg` entry follows `pg` instead:

| | `@perryts/postgres` | `@perryts/postgres/pg` |
|---|---|---|
| `int8`, `count(*)` | `bigint` | string |
| `numeric` | `Decimal` | string |
| `date`, `timestamp`, `timestamptz` | own classes | `Date` (`date` is local midnight) |
| `interval` | own class | object with `days`, `hours`, ... |
| result | `rows`, `rowsArray`, `fields`, ... | `rows`, `rowCount`, `command`, `fields` |
| errors | `PgError` | `DatabaseError` (`code`, `detail`, `constraint`, ...) |

`Pool` (`connect`, `release`, events, `max`, `idleTimeoutMillis`,
`connectionTimeoutMillis`, `maxUses`, ...), `Client` (events, callbacks, named
statements, `rowMode: 'array'`), `types.setTypeParser`, `statement_timeout`,
`query_timeout` and `options=` in the URL work as in `pg`. `tests-pg/` sends
the same calls through both packages and compares the answers, and
`tests-pg/official.mjs` runs the test suites of `pg` itself on this driver.

### Large results and COPY

`pg-cursor`, `pg-query-stream` and `pg-copy-streams` have their counterparts
here, so that a large export or import never has to fit in memory:

```ts
import Cursor from '@perryts/postgres/pg-cursor';
import QueryStream from '@perryts/postgres/pg-query-stream';
import { from as copyFrom, to as copyTo } from '@perryts/postgres/pg-copy-streams';

const client = await pool.connect();
try {
    const cursor = client.query(new Cursor('SELECT * FROM orders WHERE year = $1', [2026]));
    for (let rows = await cursor.read(1000); rows.length > 0; rows = await cursor.read(1000)) {
        // 1000 rows at a time
    }
    await cursor.close();

    for await (const row of client.query(new QueryStream('SELECT * FROM orders'))) { /* ... */ }

    await pipeline(createReadStream('orders.csv'), client.query(copyFrom('COPY orders FROM STDIN CSV')));
    await pipeline(client.query(copyTo('COPY orders TO STDOUT CSV')), createWriteStream('out.csv'));
} finally {
    client.release();
}
```

With `require()`, the classes are `require('@perryts/postgres/pg-cursor').default`
and `require('@perryts/postgres/pg-query-stream').default`. There is no
`copyStreams.both` (replication) and no `cursor.end()` (deprecated in
`pg-cursor`). A COPY that is left early still receives the rest of its data
before the connection is free; `client.release(true)` drops it instead. When
the connection is lost during a stream, the stream fails; the originals wait
forever.

### Rows as JSON

For an endpoint that only passes rows on, `rowMode: 'json'` gives the JSON
without building the rows first. **This is an addition; `pg` has no such
option**, and going back to `pg` means changing these calls:

```ts
const { json } = await pool.query({ text: 'SELECT * FROM orders', rowMode: 'json' });
response.setHeader('content-type', 'application/json');
response.end(json); // a Buffer
```

The bytes are those of `JSON.stringify(result.rows)`, type parsers included;
`rows` stays empty. CPU time of the client for 10,000 rows of 8 columns as
bytes, divided by that of `pg` with `JSON.stringify` (CI, Linux):

| | `JSON.stringify(rows)` | `rowMode: 'json'` |
|---|---|---|
| Node.js 24 | 0.69 - 0.71 | 0.16 - 0.18 |
| Bun | 0.58 - 0.60 | 0.25 - 0.26 |
| Perry 0.5.1665 | 0.42 (as text, not bytes) | 0.18 - 0.19 |

### What differs from `pg`

- Refused with an error, not ignored: `binary`, `stream`, `replication`,
  `enableChannelBinding`, and a `client_encoding` other than UTF-8.
- Not read: `~/.pgpass` and `defaults.parseInputDatesAsUTC`. There is no
  `pg.native`.
- `pipeline: true` is accepted, but queries still go out one at a time.
- Parsers are set on `types` of this package; those set on the `pg-types`
  package have no effect here.
- `client.connection` has the part of `pg`'s that query objects with `submit()`
  use. The original `pg-cursor`, `pg-query-stream` and `pg-copy-streams`, which
  Knex and TypeORM load by themselves, run on a client of this package.
- `?ssl=false` in a URL means no TLS. `pg` takes the word for a true value.
- `COPY ... FROM STDIN` sent with parameters fails; `pg` never answers.

## Architecture

```
src/
├── protocol/             wire framing + message writer/reader
├── auth/                 SCRAM-SHA-256, MD5, cleartext
├── transport/            net.Socket wrapper + Perry-vs-Node TLS upgrade
├── types/                OID → codec registry, 20 built-in codecs
├── error.ts              structured PgError
├── notice.ts             NoticeResponse parsing
├── cancel.ts             fresh-socket CancelRequest
├── url.ts                libpq connection-string parser
├── env.ts                PG* environment-variable resolver
├── sql.ts                `sql` tagged template + `raw()` escape hatch
├── pool.ts               Connection pool
├── register-defaults.ts  registers every built-in codec; called once from connect()
├── connection.ts         Connection: lifecycle, simple + extended query
└── index.ts              public barrel exports
```

### Perry AOT constraints

Every source file respects the subset Perry's compiler can lower to LLVM:

- No `?.` or `??` — use explicit `if (x === undefined)` branching.
- No `obj[variable]` dynamic key access.
- No `for...of` over arrays — use `for (let i = 0; i < arr.length; i++)`.
- No regex — `indexOf` / char-code checks.
- No `{ key }` shorthand — write `{ key: key }`.
- No capturing `this.method` in closures — module-level `Map<id, State>`
  holds connection state, with named module-level handlers.

These read like quirks in a JS runtime, but they are what makes the same
source compile to a single-binary native executable on Perry.

## Related projects

- **[PerryTS/perry](https://github.com/PerryTS/perry)** — the TypeScript-to-native
  compiler (LLVM backend) and runtime / stdlib.
- **[TuskQuery](https://github.com/TuskQuery)** — Tusk, the Perry-native Postgres
  GUI that consumes this driver.

## Performance

**Short version:** on Node.js and Bun, the `pg` entry needs about half the CPU
time of `pg` or less for results of 100 rows and more, and about the same for a
single row. Compiled by Perry, a short program starts faster, needs less memory
than on Node.js and is one file, but each query costs more CPU time, above all with
large results.

### Which one to choose

| Program | Best choice | Why |
|---|---|---|
| A server that runs for a long time and sends many queries | Node.js or Bun, with the `pg` entry | The least CPU time per query |
| A command-line tool, a short job, a machine with little memory | Compiled by Perry | Starts and ends in less than half the time of Node.js, with less memory, and there is no runtime to install |
| Large results, or an export | Node.js or Bun | Perry needs 4 to 7 times the CPU time of Node.js to read 1,000 rows and more, and twice as much if every value is also written as JSON |
| iOS, Android and other places without Node.js | Compiled by Perry | Node.js and Bun do not run there |

For a process that stays, memory is no reason for Perry: after many queries it
used about as much as Node.js or somewhat less, and Bun used the least.

### Node.js, Bun and Perry

From one [CI run](https://github.com/raliclo/perryts-postgres/actions/runs/53268647053)
on 2 January 2027: all on one machine, taking turns, best of 3 rounds. Node.js
24.24, Bun 1.5.0, Perry 0.5.1665, `pg` 8.23.1, PostgreSQL 18.7, 4 cores of an
Intel Xeon Platinum 8573C. Shared runners vary, so read the ratios.
A [second run](https://github.com/raliclo/perryts-postgres/actions/runs/53269179012)
agrees, except that Node.js needed 135 MB after many queries, not 170.

CPU time per call in ms, with the `pg` entry:

| | `pg`, Node.js | Node.js | Bun | Perry |
|---|---|---|---|---|
| `select 1` | 0.050 | 0.048 | 0.039 | 0.072 |
| 1 row by id | 0.053 | 0.047 | 0.045 | 0.079 |
| 100 rows of 8 columns | 0.311 | 0.131 | 0.154 | 0.571 |
| 1,000 rows | 2.18 | 1.01 | 0.710 | 5.06 |
| 10,000 rows | 22.5 | 8.32 | 11.1 | 58.9 |
| 10,000 rows, every value written as JSON | 48.6 | 30.5 | 19.6 | 75.6 |
| 20,000 rows by cursor | 12.7 | 7.07 | 6.46 | 52.5 |
| 50 queries at once, pool of 10 | 2.09 | 1.93 | 1.54 | 3.80 |

A short program, and a process after many queries:

| | `pg`, Node.js | Node.js | Bun | Perry |
|---|---|---|---|---|
| Start, connect, `select 1`, end: whole run | | 47 ms | 32 ms | **20 ms** |
| the same: peak memory | | 50 MB | 33 MB | **31 MB** |
| After all queries of the `pg` entry: memory | 231 MB | 170 MB | **82 MB** | 132 MB |
| To install | Node.js and `node_modules` | Node.js and `node_modules` | Bun and `node_modules` | one file of 25 MB |

The **main entry** costs more than `pg` for wide rows, because it makes
`bigint`, `Decimal` and date objects (20 columns, wall time per call in ms):

| | `pg`, Node.js | Node.js | Bun | Perry |
|---|---|---|---|---|
| `SELECT 1` | 0.050 | 0.049 | 0.038 | 0.094 |
| 1,000 rows | 3.21 | 3.80 | 4.30 | 39.3 |
| 10,000 rows | 24.9 | 38.4 | 41.9 | 407 |

`parseTypes: 'minimal'` in the options of `connect()` leaves those values as
strings. The `pg` entry does so for the types that `pg` leaves as strings.

To repeat it: `node tests-pg/db.mjs start`, then `node tests-pg/runtimes.mjs`.
The workflow `benchmark.yml` runs it on every push.

### The `pg` entry against `pg`

CPU time per call, this package divided by `pg` 8.23.1; below 1 is cheaper.
Each column compares the two on the same runtime. Apple M4, PostgreSQL 17.12,
best of 3 rounds taking turns, on a machine that was also doing other work
(`node tests-pg/bench.mjs`).

| | Node.js 26 | compiled by Perry |
|---|---|---|
| `select 1` | 1.18 | 0.88 |
| 1 row by id | 1.10 | 0.85 |
| 100 / 1,000 / 10,000 rows of 8 columns | 0.52 / 0.41 / 0.42 | 0.44 / 0.38 / 0.40 |
| the same, every value written as JSON | 0.78 / 0.71 / 0.68 | 0.55 / 0.65 / 0.70 |
| 20,000 rows by cursor, 1,000 at a time | 0.89 | 0.63 |
| 20,000 rows by `COPY TO` / `COPY FROM` | 1.07 / 0.60 | 0.25 / 0.81 |
| 50 queries at once, pool of 10 | 1.06 | 0.82 |

The JSON rows are closer to what an application sees, because it uses the
values. For very large results, read in batches with a cursor or a stream.

### Other drivers, April 2026

`bench/run-all.sh` with the main entry against a local Postgres 16, 50 timed
iterations after 5 warmups, p50 wall time. Not measured again since then.
Lower is better:

| workload     | @perryts/postgres node | @perryts/postgres bun | pg (node)   | pg-native (node)¹ | postgres.js (node) | tokio-postgres (rust) |
| ------------ | ---------------------- | --------------------- | ----------- | ----------------- | ------------------ | --------------------- |
| `SELECT 1`   | 82µs                   | 87µs                  | 82µs        | 77µs              | 85µs               | 80µs                  |
| param 1-row  | 138µs                  | 63µs                  | 132µs       | 77µs              | 137µs              | 80µs                  |
| 1000 × 20    | 3.6 ms                 | 3.4 ms                | **2.5 ms**  | 4.1 ms            | 3.0 ms             | 2.8 ms                |
| 10000 × 20   | 36.0 ms                | 33.3 ms               | **22.1 ms** | 38.0 ms           | 28.7 ms            | 26.5 ms               |

¹ `pg-native` is the libpq N-API binding. Perry cannot load such addons, and
  Bun needs a build against its own ABI. It is slower than `pg` on large
  results, because every value crosses from C into a JS object.

- **`pg`** was the fastest here on large results, because it returns `int8`,
  `numeric`, `date`, `time` and `timestamp` as strings. This is about the main
  entry; for the `pg` entry see the tables above.
- **`postgres.js`** parses some of these types, and is between the two.
- **`tokio-postgres`** is a release build with `rust_decimal`; the bench reads
  every cell into an owned value, so that lazy access does not make it look
  better than it is.

Reproduce: see [`bench/README.md`](./bench/README.md) for the full
setup (local Postgres, `npm install`, optional Rust toolchain) and
per-runner invocations. Short version:

```bash
cd bench && npm install && cd -
PGHOST=127.0.0.1 PGPORT=55432 PGUSER=$(whoami) PGDATABASE=bench \
    bench/run-all.sh
```

## Examples

Every file under [`examples/`](./examples/) is a standalone program
that compiles under Perry AND runs under Node / Bun unchanged — point
at any Postgres with the libpq environment variables and they work.
See [`examples/README.md`](./examples/README.md) for the full list.
Quick smokes if you just want to verify the driver works for you:

```bash
# Node / Bun:
PGHOST=… node --import tsx examples/perry-smoke.ts
PATH=~/.bun/bin:$PATH PGHOST=… bun examples/perry-smoke.ts

# Perry-native:
/path/to/perry compile examples/perry-smoke.ts -o /tmp/perry-smoke
PGHOST=… /tmp/perry-smoke
```

`perry-smoke.ts` covers the entire public API surface — connect,
auth, simple + extended queries, type codecs, error handling,
transactions — in ~100 lines. It's the canonical "does this driver
work for me" smoke.

## Testing

```bash
bun test                   # everything
bun test tests/unit        # pure unit tests (no DB)
bun test tests/integration # against a mock server
npm run test:tls:node      # TLS suite on Node (Bun has a known tls.connect bug)

# With a real server: set TEST_DATABASE_URL, or start one in .tmp-pg/
node tests-pg/db.mjs start
node --import tsx tests-pg/core.ts   # the main entry
node tests-pg/compare.mjs            # every answer of the pg entry against pg
node tests-pg/bench.mjs              # speed against pg
node tests-pg/db.mjs stop
```

## Status

**v0.2.0** — pre-1.0. The public surface is stable but not frozen. The
driver is tested against a mock server and, in CI, against PostgreSQL 13 to
18 on Node.js 22, Node.js 24 and Bun.

## License

MIT.
