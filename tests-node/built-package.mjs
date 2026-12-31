// The built package as Node.js users get it: run `npm run build` first.
import assert from 'node:assert';
import { test } from 'node:test';

test('Node loads the built package by its name', async () => {
    const pg = await import('@perryts/postgres');
    assert.equal(typeof pg.createPool, 'function');
    assert.equal(typeof pg.connect, 'function');
});

test('the pg-compatible entry, imported and required', async () => {
    const pg = await import('@perryts/postgres/pg');
    assert.equal(pg.default.Pool, pg.Pool);
    assert.equal(pg.types.getTypeParser(20)('9007199254740993'), '9007199254740993');
    const { createRequire } = await import('node:module');
    const required = createRequire(import.meta.url)('@perryts/postgres/pg');
    assert.equal(required.Pool, pg.Pool);
    const { default: Cursor } = await import('@perryts/postgres/pg-cursor');
    const { default: QueryStream } = await import('@perryts/postgres/pg-query-stream');
    const { from, to } = await import('@perryts/postgres/pg-copy-streams');
    assert.deepEqual([Cursor, QueryStream, from, to].map((f) => typeof f), ['function', 'function', 'function', 'function']);
});
