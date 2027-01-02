// The original pg-cursor, pg-query-stream and pg-copy-streams on a client of this package, next to the same on pg.
//   node tests-pg/others.mjs        (after `npm run build`)
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import realPg from 'pg';
import copy from 'pg-copy-streams';
import Cursor from 'pg-cursor';
import QueryStream from 'pg-query-stream';
import oursPg from '../dist/pg/index.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55871/postgres';
const text = (v) => JSON.stringify(v);
const problem = (e) => 'ERR ' + e.message + ' ' + (e.code ?? '');

const cases = {
    async cursor(c) {
        const k = c.query(new Cursor('select g, g::text as t, null as n from generate_series(1, $1::int) g', [25]));
        const out = [];
        for (let rows = await k.read(10); rows.length > 0; rows = await k.read(10)) out.push(rows);
        await k.close();
        return text(out);
    },
    async 'cursor, closed early'(c) {
        const k = c.query(new Cursor('select * from generate_series(1, 100000) g'));
        const rows = await k.read(3);
        await k.close();
        return text([rows, (await c.query('select 1 as after')).rows]);
    },
    async 'cursor, error'(c) {
        const k = c.query(new Cursor('select nope'));
        const first = await k.read(1).catch(problem);
        return text([first, (await c.query('select 1 as after')).rows]);
    },
    async 'cursor, parameter without rows'(c) {
        const k = c.query(new Cursor('create temp table nothing (a int)'));
        return text([await k.read(5), (await c.query('select count(*) from nothing')).rows]);
    },
    async stream(c) {
        const rows = [];
        for await (const row of c.query(new QueryStream('select g, now() is not null as b from generate_series(1, 1000) g', [], { batchSize: 7 }))) rows.push(row);
        return text([rows.length, rows[0], rows[999]]);
    },
    async 'stream, arrays'(c) {
        const rows = [];
        for await (const row of c.query(new QueryStream('select 1 as a, 2 as a', [], { rowMode: 'array' }))) rows.push(row);
        return text(rows);
    },
    async 'stream, left early'(c) {
        for await (const row of c.query(new QueryStream('select g from generate_series(1, 100000) g'))) if (row.g === 5) break;
        return text((await c.query('select 1 as after')).rows);
    },
    async 'stream, error in a row'(c) {
        const seen = await (async () => { for await (const _ of c.query(new QueryStream('select 10 / (5 - g) from generate_series(1, 9) g'))); })().catch(problem);
        return text([seen, (await c.query('select 1 as after')).rows]);
    },
    async 'stream, parser of the client'(c) {
        c.setTypeParser(23, (v) => 'int ' + v);
        const rows = [];
        for await (const row of c.query(new QueryStream('select 1 as a'))) rows.push(row);
        return text(rows);
    },
    async 'copy from'(c) {
        await c.query('create temp table t1 (a int, b text)');
        const s = c.query(copy.from('copy t1 from stdin csv'));
        await pipeline(Readable.from(Array.from({ length: 20000 }, (_, i) => i + ',"row, ' + i + '"\n')), s);
        return text([s.rowCount, (await c.query('select count(*), sum(a), max(b) from t1')).rows]);
    },
    async 'copy from, bad data'(c) {
        await c.query('create temp table t2 (a int)');
        const seen = await pipeline(Readable.from(['1\n', 'x\n']), c.query(copy.from('copy t2 from stdin'))).catch(problem);
        return text([seen, (await c.query('select count(*) from t2')).rows]);
    },
    async 'copy from, destroyed'(c) {
        await c.query('create temp table t3 (a int)');
        const s = c.query(copy.from('copy t3 from stdin'));
        s.write('1\n');
        s.destroy(new Error('enough'));
        const [e] = await once(s, 'error');
        return text([problem(e), (await c.query('select count(*) from t3')).rows]);
    },
    async 'copy to'(c) {
        let all = '';
        const s = c.query(copy.to('copy (select g, repeat(chr(228), 50) from generate_series(1, 20000) g) to stdout'));
        s.setEncoding('utf8');
        for await (const part of s) all += part;
        return text([all.length, all.slice(-60), s.rowCount, (await c.query('select 1 as after')).rows]);
    },
    async 'copy to, error'(c) {
        const seen = await (async () => { for await (const _ of c.query(copy.to('copy nope to stdout'))); })().catch(problem);
        return text([seen, (await c.query('select 1 as after')).rows]);
    },
    async 'Query of pg'(c) {
        const q = c.query(new realPg.Query({ name: 'q1', text: 'select $1::int as a, $2::bytea as b', values: [5, Buffer.from('hi')] }));
        const rows = [];
        q.on('row', (row) => rows.push(row));
        await once(q, 'end');
        const again = await new Promise((resolve, reject) => c.query(new realPg.Query({ name: 'q1', text: 'select $1::int as a, $2::bytea as b', values: [6, null] }, (e, r) => (e ? reject(e) : resolve(r.rows)))));
        return text([rows, again, await new Promise((resolve) => c.query(new realPg.Query('selec', (e) => resolve(problem(e))))), (await c.query('select 1 as after')).rows]);
    },
    async 'in a row without waiting'(c) {
        const a = c.query(new Cursor('select 1 as a'));
        const b = c.query('select 2 as b');
        const d = c.query(new Cursor('select 3 as d'));
        const first = a.read(5);
        const rest = [await first];
        await a.close();
        rest.push((await b).rows, await d.read(5));
        await d.close();
        return text(rest);
    },
    async 'time limit'(c) {
        const q = new realPg.Query({ text: 'select pg_sleep(0.4)', query_timeout: 100 }, () => {});
        const seen = await new Promise((resolve) => { q.callback = (e) => resolve(e ? problem(e) : 'no error'); c.query(q); });
        return text([seen, (await c.query('select 1 as after')).rows]);
    },
    async 'lost connection'(c, D) {
        c.on('error', () => {});
        const k = c.query(new Cursor('select pg_sleep(5)'));
        const read = k.read(1).then(() => 'read', (e) => problem(e));
        const other = new D.Client(url);
        await other.connect();
        await new Promise((r) => setTimeout(r, 50));
        await other.query('select pg_terminate_backend($1)', [c.processID]);
        await other.end();
        return await read;
    },
};

let bad = 0;
for (const [name, run] of Object.entries(cases)) {
    const answers = await Promise.all([realPg, oursPg].map(async (D) => {
        const c = new D.Client(url);
        await c.connect();
        const limit = new Promise((resolve) => setTimeout(() => resolve('no answer'), 8000).unref());
        const answer = await Promise.race([run(c, D).catch(problem), limit]);
        await Promise.race([c.end(), limit]);
        return answer;
    }));
    const same = answers[0] === answers[1];
    bad += same ? 0 : 1;
    console.log((same ? 'same  ' : 'DIFF  ') + name + (same ? '' : '\n   pg:   ' + answers[0].slice(0, 500) + '\n   ours: ' + answers[1].slice(0, 500)));
}
console.log(Object.keys(cases).length - bad + ' of ' + Object.keys(cases).length + ' the same as pg');
process.exit(bad === 0 ? 0 : 1);
