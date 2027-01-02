# Replacing `pg` with `@perryts/postgres`

For programs that use [node-postgres](https://node-postgres.com) (`pg` 8.x).
Only the imports change; queries, results and error handling stay as they are.
The entries described here are in version 0.3.0 and later.

## 1. Install

```bash
npm install @perryts/postgres
```

Keep `pg` installed until the change has proved itself. Going back is then a
matter of restoring the imports. Other packages may also need `pg`:
`npm ls pg` shows which.

## 2. Change the imports

| Before | After |
|---|---|
| `pg` | `@perryts/postgres/pg` |
| `pg-cursor` | `@perryts/postgres/pg-cursor` |
| `pg-query-stream` | `@perryts/postgres/pg-query-stream` |
| `pg-copy-streams` | `@perryts/postgres/pg-copy-streams` |
| `@types/pg` | not needed, types are included |

Find them all:

```bash
grep -rnE "(from|require\(|import\()\s*['\"]pg(-cursor|-query-stream|-copy-streams)?['\"]" --include='*.ts' --include='*.tsx' --include='*.js' --include='*.mjs' --exclude-dir=node_modules .
```

Build scripts, Dockerfiles and bundler settings can name `pg` too, for example
a check for `node_modules/pg` or `--external pg-native`. The search above does
not find those; this one does, with some lines that are not about the package:

```bash
git grep -nwE 'pg|pg-native|pg-cursor|pg-query-stream|pg-copy-streams' -- ':!*lock*'
```

```ts
import pg, { Pool, types, type PoolClient } from '@perryts/postgres/pg';

const { Pool } = require('@perryts/postgres/pg');
const Cursor = require('@perryts/postgres/pg-cursor').default;             // note .default
const QueryStream = require('@perryts/postgres/pg-query-stream').default;  // note .default
```

Use one entry throughout. The main entry, `@perryts/postgres`, has another API
and returns `bigint`, `Decimal` and its own date classes. Parsers set with
`types.setTypeParser` apply to the package they were set on, so a program that
still uses `pg` in one place needs them in both.

## 3. Check before you switch

- **`?ssl=false` in a connection string.** `pg` takes the word for a true
  value and uses TLS; here it means no TLS. The connection is then **not
  encrypted, and nothing says so**. Write `?sslmode=verify-full` for TLS, or
  `?sslmode=disable` for none. Look at the settings of every environment, not
  only at the code.
- **`~/.pgpass` is not read.** Give the password in the connection string, in
  `password` or in `PGPASSWORD`.
- **`pg.native` and `defaults.parseInputDatesAsUTC`** do not work here.
- **Parsers set on the `pg-types` package** have no effect here. Set them on
  `types` of this package.
- **The inside of a client.** `client.connection` is another object than in
  `pg`, with the part that query objects with a `submit()` method use.
- **Libraries that import `pg` themselves** go on using `pg`. Those that take
  a pool or client from you call it like your own code does. The original
  `pg-cursor`, `pg-query-stream` and `pg-copy-streams` work on a client of
  this package. Queries, transactions and streams of Knex 3.3 and TypeORM 1.1
  gave the same answers as with `pg` in a short test; run your own as well.

These are refused with an error, so a first run shows them: `binary`,
`stream`, `replication`, `enableChannelBinding`, and a `client_encoding` other
than UTF-8. `copyStreams.both` and `cursor.end()` do not exist.

## 4. Test, then switch step by step

1. Type check and run the program's own tests.
2. Run them once more with the database restarted in between; the pool should
   recover without a restart of the program.
3. Switch the least important service first and watch errors, connections and
   memory for a while.

## Optional: rows as JSON

After the switch, endpoints that only pass rows on can ask for
`rowMode: 'json'` and send `result.json`; see the README. `pg` does not have
this option, so leave it out until you no longer need the way back.

## What behaves better

- A connection lost during a query stream makes the stream fail. The original
  package never ends it.
- `COPY ... FROM STDIN` without a stream fails also when sent with parameters.
  `pg` never answers.

## Upgrading `@perryts/postgres` from 0.2.3

The main entry keeps its result types. What changed:

- The pool drops connections the server closed. Code that worked around this
  can go.
- A query sent while another runs on the same connection waits for its turn;
  before, it was rejected.
- `Date`, array, object and `Buffer` parameters are encoded for Postgres;
  before, they failed or were damaged. Objects are sent as JSON.
- `interval` fields hold their values; before, they were 0.
- `options=` in a URL is sent to the server, and `parseTypes` works in
  `createPool`. Both were ignored, so a setting that never had an effect has
  one now.

## How it is checked

`tests-pg/compare.mjs` sends the same calls through `pg` and its companion
packages and through these entries, on the same database, and compares every
answer. CI does so on PostgreSQL 13 to 18 with Node.js 22, Node.js 24 and Bun, and
with a program compiled by the current release of Perry.

`tests-pg/official.mjs` runs the test suites of `pg` 8.23.1, `pg-pool`,
`pg-cursor`, `pg-query-stream` and `pg-copy-streams` with this driver in their
place. Of the 460 tests that pass with the originals, 445 pass here. The files
with the other 15 are listed at the top of that script, each with its reason;
most use the private parts of `pg`. With the original cursor and stream
packages on a client of this one, all 140 of their tests pass.
