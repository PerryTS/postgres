// The built package as Node.js users get it: run `npm run build` first.
import assert from 'node:assert';
import { test } from 'node:test';

test('Node loads the built package by its name', async () => {
    const pg = await import('@perryts/postgres');
    assert.equal(typeof pg.createPool, 'function');
    assert.equal(typeof pg.connect, 'function');
});
