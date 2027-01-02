// The same calls through pg-cursor, pg-query-stream and pg-copy-streams and
// through this package's versions of them.
import { pipeline } from 'node:stream/promises';
import { Readable, Writable } from 'node:stream';
import { sleep } from './env';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Step = (name: string, f: () => Promise<Any>) => Promise<void>;

const SERIES = 'select g as a, \'row \' || g as b from generate_series(1, $1::int) g';

export async function compareStreams(D: Any, group: string, step: Step, open: (extra?: Any) => Any): Promise<void> {
    const pool = open({ max: 1 });
    /** Run with a client that must still work afterwards. */
    const using = (name: string, f: (c: Any) => Promise<Any>): Promise<void> => step(name, async () => {
        const c = await pool.connect();
        try {
            const out = await f(c);
            const after = (await c.query('select 7 as ok')).rows[0].ok;
            return [out, after, c.getTransactionStatus()];
        } finally {
            c.release();
        }
    });
    const failed = (p: Promise<Any>): Promise<string> => p.then(() => 'no error', (e: Any) => e.code + ' ' + e.message);

    if (group === 'cursor') {
        await using('batches', async (c) => {
            const cursor = c.query(new D.Cursor(SERIES, [7]));
            const out: Any[] = [];
            for (let i = 0; i < 4; i++) out.push(await cursor.read(3));
            await cursor.close();
            return out;
        });
        await using('exact batch', async (c) => {
            const cursor = c.query(new D.Cursor(SERIES, [4]));
            const out = [await cursor.read(2), await cursor.read(2), await cursor.read(2), await cursor.read(2)];
            await cursor.close();
            return out;
        });
        await using('closed early', async (c) => {
            const cursor = c.query(new D.Cursor(SERIES, [100000]));
            const rows = await cursor.read(5);
            await cursor.close();
            return [rows.length, await cursor.read(5)];
        });
        await using('closed without reading', async (c) => {
            const cursor = c.query(new D.Cursor(SERIES, [100000]));
            await cursor.close();
            return 'closed';
        });
        await using('closed twice', async (c) => {
            const cursor = c.query(new D.Cursor(SERIES, [3]));
            await cursor.read(10);
            await cursor.close();
            await cursor.close();
            return 'closed';
        });
        await using('callback', (c) => new Promise((resolve) => {
            const cursor = c.query(new D.Cursor(SERIES, [3]));
            cursor.read(2, (err: Any, rows: Any, result: Any) => {
                const first = [err, rows, result.fields.map((f: Any) => f.name + f.dataTypeID), result.command, result.rowCount, result.rows.length];
                cursor.read(5, (err2: Any, rows2: Any, result2: Any) => {
                    cursor.close(() => resolve([first, err2, rows2, result2.command, result2.rowCount]));
                });
            });
        }));
        await using('events', async (c) => {
            const events: string[] = [];
            const cursor = c.query(new D.Cursor(SERIES, [3]));
            cursor.on('row', (row: Any, result: Any) => events.push(row.b + ' of ' + result.fields.length));
            cursor.on('end', (result: Any) => events.push('end ' + result.command + ' ' + result.rowCount));
            await cursor.read(2);
            await cursor.read(2);
            await sleep(20);
            return events;
        });
        await using('array rows', async (c) => {
            const cursor = c.query(new D.Cursor('select 1 as a, 2 as a, null as b', [], { rowMode: 'array' }));
            return cursor.read(10);
        });
        await using('own types', async (c) => {
            const cursor = c.query(new D.Cursor('select 1::int8 as a, now() as b', null, { types: { getTypeParser: (oid: number) => () => 'type ' + oid } }));
            return cursor.read(10);
        });
        await using('types of values', async (c) => {
            const cursor = c.query(new D.Cursor("select $1::int8 as big, $2::numeric as n, $3::jsonb as j, $4::int[] as l, $5::timestamptz as t, $6::bytea as y, $7::text as nothing",
                ['9007199254740993', '1.50', { a: [1] }, [1, 2], new Date(1782880496789), Buffer.from([0, 255]), null]));
            return cursor.read(10);
        });
        await using('insert', async (c) => {
            await c.query('create temp table cu(a int)');
            const cursor = c.query(new D.Cursor('insert into cu values (1), (2)'));
            const rows = await cursor.read(10);
            return [rows, (await c.query('select * from cu')).rows];
        });
        await using('insert returning', async (c) => {
            const cursor = c.query(new D.Cursor('insert into cu values (3), (4), (5) returning a'));
            const rows = [await cursor.read(2), await cursor.read(2)];
            return [rows, (await c.query('select count(*)::int as n from cu')).rows];
        });
        await using('empty text', async (c) => {
            const cursor = c.query(new D.Cursor(''));
            return cursor.read(1);
        });
        await using('syntax error', async (c) => {
            const cursor = c.query(new D.Cursor('selec'));
            return [await failed(cursor.read(1)), await failed(cursor.read(1))];
        });
        await using('error in a later batch', async (c) => {
            const cursor = c.query(new D.Cursor('select 10 / (4 - g) as a from generate_series(1, 9) g'));
            return [await cursor.read(2), await failed(cursor.read(5)), await failed(cursor.read(5))];
        });
        await using('error event', async (c) => {
            const cursor = c.query(new D.Cursor('select * from no_such_table'));
            const seen: string[] = [];
            cursor.on('error', (e: Any) => seen.push(e.code));
            const answer = await failed(cursor.read(1));
            return [answer, seen];
        });
        await using('in a transaction', async (c) => {
            await c.query('begin');
            const cursor = c.query(new D.Cursor(SERIES, [10]));
            const rows = await cursor.read(3);
            await cursor.close();
            const status = c.getTransactionStatus();
            await c.query('commit');
            return [rows.length, status];
        });
        await using('queries wait for the cursor', async (c) => {
            const cursor = c.query(new D.Cursor(SERIES, [6]));
            const later = c.query('select 9 as nine');
            const first = await cursor.read(4);
            const second = await cursor.read(4);
            return [first.length, second.length, (await later).rows];
        });
        await using('two cursors', async (c) => {
            const a = c.query(new D.Cursor(SERIES, [3]));
            const b = c.query(new D.Cursor(SERIES, [2]));
            const other = b.read(5);
            const rows = await a.read(5);
            return [rows.length, (await other).length];
        });
        await using('large', async (c) => {
            const cursor = c.query(new D.Cursor(SERIES, [25000]));
            let count = 0;
            let sum = 0;
            for (;;) {
                const rows = await cursor.read(1000);
                if (rows.length === 0) break;
                count += rows.length;
                for (let i = 0; i < rows.length; i++) sum += rows[i].a;
            }
            return [count, sum];
        });
        await step('connection lost', async () => {
            const p = open({ max: 1 });
            const c = await p.connect();
            c.on('error', () => {});
            const cursor = c.query(new D.Cursor(SERIES, [1000]));
            await cursor.read(1);
            await pool.query('select pg_terminate_backend($1)', [c.processID]);
            await sleep(50);
            const out = await failed(cursor.read(5));
            c.release(true);
            return out.slice(0, 5);
        });

        const all = async (stream: Any): Promise<Any[]> => {
            const rows: Any[] = [];
            for await (const row of stream) rows.push(row);
            return rows;
        };
        await using('stream', async (c) => all(c.query(new D.QueryStream(SERIES, [5]))));
        await using('stream, small batches', async (c) => {
            const rows = await all(c.query(new D.QueryStream(SERIES, [250], { batchSize: 10 })));
            return [rows.length, rows[249]];
        });
        await using('stream, empty', async (c) => all(c.query(new D.QueryStream('select 1 where false'))));
        await using('stream, arrays', async (c) => all(c.query(new D.QueryStream(SERIES, [2], { rowMode: 'array' }))));
        await using('stream, large', async (c) => {
            let sum = 0;
            for await (const row of c.query(new D.QueryStream(SERIES, [25000], { highWaterMark: 1000 }))) sum += row.a;
            return sum;
        });
        await using('stream, left early', async (c) => {
            let n = 0;
            for await (const _ of c.query(new D.QueryStream(SERIES, [100000]))) {
                n += 1;
                if (n === 3) break;
            }
            return n;
        });
        await using('stream, destroyed', async (c) => {
            const stream = c.query(new D.QueryStream(SERIES, [100000]));
            const closed = new Promise((resolve) => stream.on('close', resolve));
            stream.once('data', () => stream.destroy());
            await closed;
            return stream.destroyed;
        });
        await using('stream, error', async (c) => failed(all(c.query(new D.QueryStream('selec')))));
        await using('stream, late error', async (c) =>
            failed(all(c.query(new D.QueryStream('select 10 / (300 - g) as a from generate_series(1, 900) g')))));
        await using('stream, pipeline', async (c) => {
            let text = '';
            const sink = new Writable({ objectMode: true, write: (row: Any, _e: Any, cb: Any) => { text += row.b + ';'; setImmediate(cb); } });
            await pipeline(c.query(new D.QueryStream(SERIES, [30], { batchSize: 4 })), sink);
            return text;
        });
        await step('stream through pool.query', () => new Promise((resolve) => {
            const rows: Any[] = [];
            const stream = new D.QueryStream(SERIES, [3]);
            stream.on('data', (row: Any) => rows.push(row));
            pool.query(stream, (err: Any) => resolve([err ? err.message : null, rows, pool.idleCount]));
        }));
    }

    if (group === 'copy') {
        await pool.query('create temp table co(id int primary key, t text)');
        const rows = async (c: Any): Promise<Any[]> => (await c.query('select * from co order by id')).rows;
        const clear = (c: Any): Promise<Any> => c.query('truncate co');
        const text = async (stream: Any): Promise<string> => {
            const parts: Buffer[] = [];
            for await (const part of stream) parts.push(part);
            return Buffer.concat(parts).toString('utf8');
        };
        await using('from', async (c) => {
            const stream = c.query(D.copyFrom('copy co from stdin'));
            await pipeline(Readable.from(['1\tone\n', '2\t繁體', '中文\n3\t\\N\n']), stream);
            return [stream.rowCount, await rows(c)];
        });
        await using('from, csv', async (c) => {
            await clear(c);
            const stream = c.query(D.copyFrom('copy co from stdin with (format csv, header)'));
            await pipeline(Readable.from([Buffer.from('id,t\n1,"a, ""b"""\n'), Buffer.from('2,\n')]), stream);
            return [stream.rowCount, await rows(c)];
        });
        await using('from, write and end', async (c) => {
            await clear(c);
            const stream = c.query(D.copyFrom('copy co from stdin'));
            for (let i = 0; i < 50; i++) stream.write(i + '\tx\n');
            stream.end('50\tlast\n');
            await new Promise((resolve, reject) => { stream.on('finish', resolve); stream.on('error', reject); });
            return [stream.rowCount, (await rows(c)).length];
        });
        await using('from, nothing', async (c) => {
            const stream = c.query(D.copyFrom('copy co from stdin'));
            await pipeline(Readable.from([]), stream);
            return stream.rowCount;
        });
        await using('from, large', async (c) => {
            await clear(c);
            const stream = c.query(D.copyFrom('copy co from stdin'));
            async function* source(): AsyncGenerator<string> {
                for (let i = 0; i < 200; i++) {
                    let part = '';
                    for (let k = 0; k < 500; k++) part += (i * 500 + k) + '\t' + 'x'.repeat(60) + '\n';
                    yield part;
                }
            }
            await pipeline(source(), stream);
            return [stream.rowCount, (await c.query('select count(*)::int as n, sum(id)::text as s, sum(length(t))::int as l from co')).rows];
        });
        await using('to', async (c) => {
            const stream = c.query(D.copyTo('copy (select g, g * 2 from generate_series(1, 3) g) to stdout'));
            return [await text(stream), stream.rowCount];
        });
        await using('to, csv', async (c) => text(c.query(D.copyTo("copy (select 1 as a, 'x,\"y\"' as b) to stdout with (format csv, header)"))));
        await using('to, nothing', async (c) => text(c.query(D.copyTo('copy (select 1 where false) to stdout'))));
        await using('to, binary', async (c) => {
            const stream = c.query(D.copyTo('copy (select 1::int4) to stdout with (format binary)'));
            const parts: Buffer[] = [];
            for await (const part of stream) parts.push(part);
            return Buffer.concat(parts).toString('hex');
        });
        await using('to, large and slow', async (c) => {
            const stream = c.query(D.copyTo('copy co to stdout'));
            let size = 0;
            let lines = 0;
            let n = 0;
            for await (const part of stream) {
                size += part.length;
                for (let i = 0; i < part.length; i++) if (part[i] === 10) lines += 1;
                n += 1;
                if (n % 20 === 0) await sleep(1);
            }
            return [size, lines, stream.rowCount];
        });
        await using('to, one big value', async (c) => {
            const out = await text(c.query(D.copyTo("copy (select repeat('0123456789', 300000)) to stdout")));
            return [out.length, out.slice(0, 12), out.slice(-3)];
        });
        await using('from one table to another', async (c) => {
            await clear(c);
            await c.query("insert into co select g, 'n' || g from generate_series(1, 1000) g");
            const other = await open({ max: 1 }).connect();
            await other.query('create temp table co2(id int, t text)');
            const target = other.query(D.copyFrom('copy co2 from stdin'));
            await pipeline(c.query(D.copyTo('copy co to stdout')), target);
            const out = (await other.query('select count(*)::int as n, max(t) as m from co2')).rows;
            other.release(true);
            return [target.rowCount, out];
        });
        await using('to, syntax error', async (c) => failed(text(c.query(D.copyTo('copy nothing_here to stdout')))));
        await using('to, error after some rows', async (c) =>
            failed(text(c.query(D.copyTo('copy (select 10 / (5000 - g) from generate_series(1, 9000) g) to stdout')))));
        await using('from, no such table', async (c) =>
            failed(new Promise((resolve, reject) => { const s = c.query(D.copyFrom('copy nothing_here from stdin')); s.on('error', reject); s.on('finish', resolve); s.end('1\n'); })));
        await using('from, bad row', async (c) =>
            failed(new Promise((resolve, reject) => { const s = c.query(D.copyFrom('copy co from stdin')); s.on('error', reject); s.on('finish', resolve); s.end('x\ty\n'); })));
        await using('from, duplicate key', async (c) =>
            failed(new Promise((resolve, reject) => { const s = c.query(D.copyFrom('copy co from stdin')); s.on('error', reject); s.on('finish', resolve); s.end('1\ty\n'); })));
        await using('from, the source fails', async (c) => {
            await clear(c);
            async function* source(): AsyncGenerator<string> { yield '1\tone\n'; await sleep(20); throw new Error('disk gone'); }
            const answer = await failed(pipeline(source(), c.query(D.copyFrom('copy co from stdin'))));
            await sleep(30);
            return [answer, await rows(c)];
        });
        await using('from, rolled back', async (c) => {
            await c.query('begin');
            await pipeline(Readable.from(['8\teight\n']), c.query(D.copyFrom('copy co from stdin')));
            const during = await rows(c);
            await c.query('rollback');
            return [during, await rows(c)];
        });
    }
}
