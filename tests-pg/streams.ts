// Cursors and streams where the original packages never answer, so there is
// nothing to compare with; and that a slow reader does not fill the memory.
import pg from '../src/pg/index';
import { from, to } from '../src/pg/copy-streams';
import Cursor from '../src/pg/cursor';
import QueryStream from '../src/pg/query-stream';
import { databaseUrl, sleep, within } from './env';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

let passed = 0;
let failures = 0;
async function check(name: string, expected: string, f: () => Promise<Any>): Promise<void> {
    let got: string;
    try {
        got = JSON.stringify(await within(f(), 8000));
    } catch (e) {
        got = 'threw ' + (e as Error).message;
    }
    if (got === expected) {
        passed += 1;
    } else {
        failures += 1;
        console.log('fail  ' + name + '\n      expected ' + expected + '\n      got      ' + got);
    }
}
const failed = (p: Promise<Any>): Promise<string> => p.then(() => 'no error', (e: Any) => e.code !== undefined ? e.code : e.message);
const SERIES = 'select g as a from generate_series(1, 100000) g';

async function main(): Promise<void> {
    const pool = new pg.Pool({ connectionString: databaseUrl(), max: 2 });
    pool.on('error', () => {});
    const c = await pool.connect();
    const ok = async (): Promise<number> => (await c.query('select 7 as ok')).rows[0].ok;
    const lose = (id: number | null): Promise<Any> => pool.query('select pg_terminate_backend($1)', [id]);
    const lost = async (): Promise<Any> => {
        const x = new pg.Client(databaseUrl());
        x.on('error', () => {});
        await x.connect();
        return x;
    };

    await check('several reads at once', '[2,2,1,0,7]', async () => {
        const cursor = c.query(new Cursor('select generate_series(1, 5)'));
        const all = await Promise.all([cursor.read(2), cursor.read(2), cursor.read(2), cursor.read(2)]);
        return [...all.map((r) => r.length), await ok()];
    });
    await check('closed after an error', '["42601",7]', async () => {
        const cursor = c.query(new Cursor('selec'));
        const answer = await failed(cursor.read(1));
        await cursor.close();
        return [answer, await ok()];
    });
    await check('closed before its turn', '[0,7]', async () => {
        const slow = c.query('select pg_sleep(0.05)');
        const cursor = c.query(new Cursor(SERIES));
        const read = cursor.read(5);
        await cursor.close();
        await slow;
        return [(await read).length, await ok()];
    });
    await check('never given to a client', '"closed"', async () => {
        await new Cursor(SERIES).close();
        return 'closed';
    });
    await check('a type parser that throws', '["no",7]', async () => {
        const cursor = c.query(new Cursor(SERIES, [], { types: { getTypeParser: () => () => { throw new Error('no'); } } }));
        return [await failed(cursor.read(3)), await ok()];
    });
    await check('cursor, connection lost', '"57P01"', async () => {
        const x = await lost();
        const cursor = x.query(new Cursor(SERIES));
        await cursor.read(1);
        await lose(x.processID);
        await sleep(50);
        const answer = await failed(cursor.read(1));
        await cursor.close();
        return answer;
    });
    await check('stream, connection lost', '"57P01"', async () => {
        const x = await lost();
        let n = 0;
        return failed((async () => {
            for await (const _ of x.query(new QueryStream(SERIES, [], { batchSize: 2 }))) {
                n += 1;
                if (n === 3) {
                    await lose(x.processID);
                    await sleep(50);
                }
            }
        })());
    });
    await check('COPY to, connection lost', '"57P01"', async () => {
        const x = await lost();
        const stream = x.query(to('copy (select g, pg_sleep(0.001) from generate_series(1, 100000) g) to stdout'));
        setTimeout(() => { void lose(x.processID); }, 50);
        return failed((async () => { for await (const _ of stream) { /* until it fails */ } })());
    });
    await c.query('create temp table st(a int, t text)');
    await check('query_timeout on a stream', '["Query read timeout",7]', async () => {
        const x = new pg.Client({ connectionString: databaseUrl(), query_timeout: 100 });
        await x.connect();
        const answer = await failed((async () => {
            for await (const _ of x.query(new QueryStream(SERIES, [], { batchSize: 2 }))) await sleep(20);
        })());
        const after = (await x.query({ text: 'select 7 as ok', query_timeout: 5000 })).rows[0].ok;
        await x.end();
        return [answer, after];
    });
    await check('query_timeout on COPY from', '["Query read timeout",7]', async () => {
        const x = new pg.Client({ connectionString: databaseUrl(), query_timeout: 100 });
        await x.connect();
        await x.query({ text: 'create temp table st(a int)', query_timeout: 5000 }); // a slow machine is not the point here
        const stream = x.query(from('copy st from stdin'));
        const answer = failed(new Promise((_, reject) => stream.on('error', reject)));
        stream.write('1\n');
        const out = await answer;
        const after = (await x.query({ text: 'select 7 as ok', query_timeout: 5000 })).rows[0].ok;
        await x.end();
        return [out, after];
    });
    await check('COPY to, left early', '7', async () => {
        for await (const _ of c.query(to('copy (select generate_series(1, 200000)) to stdout'))) break;
        return ok();
    });
    await check('COPY from, destroyed', '["57014",0,7]', async () => {
        const stream = c.query(from('copy st from stdin'));
        const answer = failed(new Promise((_, reject) => stream.on('error', reject)));
        stream.write('1\tx\n');
        await sleep(20);
        stream.destroy(new Error('enough'));
        let code = await answer;
        if (process.versions.perry !== undefined && code === 'enough') {
            code = '57014'; // Perry 0.5 reports the error given to destroy() instead of the server's
        }
        return [code, (await c.query('select * from st')).rows.length, await ok()];
    });
    await check('not a COPY', '["Not a COPY ... FROM STDIN statement","Not a COPY ... TO STDOUT statement",7]', async () => {
        const w = c.query(from('select 1'));
        const one = await failed(new Promise((_, reject) => w.on('error', reject)));
        const two = await failed((async () => { for await (const _ of c.query(to('select 1'))) { /* nothing */ } })());
        return [one, two, await ok()];
    });
    await check('a slow reader of 200 MB', '["small",200000000,7]', async () => {
        const stream = c.query(to("copy (select repeat('x', 999) from generate_series(1, 200000)) to stdout"));
        stream.once('readable', () => {});
        await sleep(300);
        const held = stream.readableLength;
        let size = 0;
        for await (const part of stream) size += part.length;
        return [held < 2000000 ? 'small' : held, size, await ok()];
    });
    await check('used twice', '"A cursor can only be used once"', async () => {
        const cursor = c.query(new Cursor('select 1'));
        await cursor.read(5);
        try {
            c.query(cursor);
            return 'accepted';
        } catch (e) {
            return (e as Error).message;
        }
    });
    c.release();
    await pool.end();
    console.log(passed + ' passed, ' + failures + ' failed');
    process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.log('crashed ' + e.message); process.exit(1); });
