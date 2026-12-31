// The driver's own API against a real server. Prints ok / FAIL per check; exit code 1 when any fails.
// Usage: node --import tsx tests-pg/core.ts [restart]
import { connect, createPool, sql } from '../src/index';
import { databaseUrl, restartServer, sleep, within } from './env';

let failed = 0;
let passed = 0;

function same(actual: unknown, expected: unknown): void {
    const a = String(actual);
    const e = String(expected);
    if (a !== e) {
        throw new Error('expected ' + e + ', got ' + a);
    }
}

async function check(name: string, f: () => Promise<void>): Promise<void> {
    try {
        await within(f(), 15000);
        passed += 1;
        console.log('ok    ' + name);
    } catch (e) {
        failed += 1;
        console.log('FAIL  ' + name + ' -- ' + (e as Error).message);
    }
}

async function lostConnections(): Promise<void> {
    await check('1 pool: an idle connection the server closed is replaced', async () => {
        const pool = createPool({ url: databaseUrl(), max: 1 });
        const other = await connect(databaseUrl());
        const pid = (await pool.query<{ p: number }>('select pg_backend_pid() as p')).rows[0].p;
        await other.query('select pg_terminate_backend($1)', [pid]);
        await sleep(200);
        const r = await pool.query<{ a: number }>('select 7 as a');
        same(r.rows[0].a, 7);
        same(pool.size().total, 1);
        await pool.end();
        await other.close();
    });
    await check('1 pool: a connection that dies in use frees its place for a waiter', async () => {
        const pool = createPool({ url: databaseUrl(), max: 1, acquireTimeoutMs: 3000 });
        const other = await connect(databaseUrl());
        const conn = await pool.acquire();
        const pid = (await conn.query<{ p: number }>('select pg_backend_pid() as p')).rows[0].p;
        const waiting = pool.query<{ a: number }>('select 8 as a');
        const dying = conn.query('select pg_sleep(10)').then(() => 'answered', () => 'rejected');
        await sleep(100);
        await other.query('select pg_terminate_backend($1)', [pid]);
        same(await dying, 'rejected');
        pool.release(conn);
        same((await waiting).rows[0].a, 8);
        await pool.end();
        await other.close();
    });
    await check('1 pool: a failed connect does not strand the callers behind it', async () => {
        const pool = createPool({ url: databaseUrl(), database: 'no_such_database', max: 1, acquireTimeoutMs: 1500 });
        const results = await Promise.all([1, 2, 3].map(() =>
            pool.query('select 1').then(() => 'answered', (e) => String(e.code))));
        same(results.join(), '3D000,3D000,3D000');
        await pool.end();
    });
}

async function restart(): Promise<void> {
    await check('1 pool: recovers after the server restarts', async () => {
        const pool = createPool({ url: databaseUrl(), max: 3 });
        await Promise.all([1, 2, 3].map(() => pool.query('select pg_sleep(0.05)')));
        same(pool.size().idle, 3);
        restartServer();
        // The port may accept connections a moment after the restart command returns.
        let answer = 'none';
        for (let i = 0; i < 40 && answer !== '9'; i++) {
            try {
                answer = String((await pool.query<{ a: number }>('select 9 as a')).rows[0].a);
            } catch (e) {
                answer = (e as Error).message;
                await sleep(250);
            }
        }
        same(answer, 9);
        const all = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => pool.query<{ a: number }>('select $1::int as a', [n])));
        same(all.map((r) => r.rows[0].a).join(), '1,2,3,4,5,6');
        await pool.end();
    });
}

async function rest(): Promise<void> {
    const conn = await connect(databaseUrl());
    const one = async (text: string, params?: unknown[]): Promise<unknown> =>
        (await conn.query<{ v: unknown }>(text, params)).rows[0].v;

    await check('2 parameter: Date', async () => {
        same(await one("select ($1::timestamptz = '2026-12-31T00:00:00.123Z') as v", [new Date('2026-12-31T00:00:00.123Z')]), true);
    });
    await check('2 parameter: Date with a declared type', async () => {
        const r = await conn.query<{ v: boolean }>("select ($1 = '2026-12-31T00:00:00.123Z'::timestamptz) as v",
            [new Date('2026-12-31T00:00:00.123Z')], [1184]);
        same(r.rows[0].v, true);
    });
    await check('2 parameter: arrays', async () => {
        same(await one('select 2 = any($1::int[]) as v', [[1, 2]]), true);
        same(await one('select $1::text[] = array[\'a\', \'b,"c\\\', null, \'\', \'NULL\', \'{x}\'] as v', [['a', 'b,"c\\', null, '', 'NULL', '{x}']]), true);
        same(await one('select $1::int[] = array[[1,2],[3,4]] as v', [[[1, 2], [3, 4]]]), true);
        same(await one("select $1::int[] = '{}'::int[] as v", [[]]), true);
    });
    await check('2 parameter: object to jsonb', async () => {
        same(await one("select $1::jsonb->>'a' as v", [{ a: '繁體' }]), '繁體');
    });
    await check('2 parameter: Buffer keeps every byte', async () => {
        same(await one("select encode($1::bytea, 'hex') as v", [Buffer.from([0, 1, 127, 128, 255, 92])]), '00017f80ff5c');
        same(await one("select encode($1::bytea, 'hex') as v", [new Uint8Array([250, 0, 9])]), 'fa0009');
        same(await one("select encode(($1::bytea[])[2], 'hex') as v", [[Buffer.from([1]), Buffer.from([0, 255])]]), '00ff');
    });
    await check('2 parameter: values this driver returned go back in', async () => {
        const r = await conn.query<Record<string, unknown>>(
            "select 1.50::numeric as n, 9007199254740993::int8 as b, '2026-12-31'::date as d, '2026-12-31 08:00:00.123456+08'::timestamptz as t, '1 day 02:00:00'::interval as i");
        const row = r.rows[0];
        same(await one(
            "select ($1::numeric = 1.50 and $2::int8 = 9007199254740993 and $3::date = '2026-12-31' and $4::timestamptz = '2026-12-31 08:00:00.123456+08' and $5::interval = '1 day 2 hours') as v",
            [row.n, row.b, row.d, row.t, row.i]), true);
    });
    await check('2 parameter: sql template', async () => {
        const r = await conn.query<{ v: boolean }>(sql`select ${3}::int = any(${[1, 2, 3]}::int[]) as v`);
        same(r.rows[0].v, true);
    });

    const styles = ['postgres', 'postgres_verbose', 'iso_8601', 'sql_standard'];
    const values = [
        '1 day 2 hours', '0', '1 year 2 mons 3 days 04:05:06.789', '-1 day -02:03:04.5', '1 day -00:00:00.000001',
        '-1 year -2 mons', '-3 mons 4 days', '100:00:00', '-00:00:01.5', '1 mon', '-5 days', '-1 year -2 mons -3 days -04:05:06',
        '178000000 years', '-3 days 04:00:00',
    ];
    for (let s = 0; s < styles.length; s++) {
        await check('6 interval fields, intervalstyle ' + styles[s], async () => {
            await conn.query('set intervalstyle to ' + styles[s]);
            const bad: string[] = [];
            for (let i = 0; i < values.length; i++) {
                const r = await conn.query<Record<string, any>>(
                    'select v, (extract(year from v) * 12 + extract(month from v))::text as mon, extract(day from v)::text as day, '
                    + '(extract(hour from v)::numeric * 3600000000 + extract(minute from v)::numeric * 60000000 + extract(microseconds from v)::numeric)::bigint::text as us '
                    + 'from (select $1::text::interval as v) x', [values[i]]);
                const row = r.rows[0];
                const got = row.v.months + '/' + row.v.days + '/' + row.v.microseconds.toString();
                const want = row.mon + '/' + row.day + '/' + row.us;
                if (got !== want) {
                    bad.push(values[i] + ' (' + row.v.raw + '): ' + got + ' not ' + want);
                }
            }
            await conn.query('reset intervalstyle');
            if (bad.length > 0) {
                throw new Error(bad.length + ' of ' + values.length + ' wrong, first: ' + bad[0]);
            }
        });
    }

    await check('8 two queries at once on one connection are queued', async () => {
        const rs = await Promise.all([
            conn.query<{ a: number }>('select 1 as a'),
            conn.query<{ a: number }>('select $1::int as a', [2]),
            conn.query('selec').then(() => 'answered', (e) => String(e.code)),
            conn.query<{ a: number }>('select 3 as a'),
        ]);
        same([(rs[0] as any).rows[0].a, (rs[1] as any).rows[0].a, rs[2], (rs[3] as any).rows[0].a].join(), '1,2,42601,3');
    });
    await check('8 queued queries are rejected when the connection goes away', async () => {
        const c = await connect(databaseUrl());
        const pid = c.backendPid;
        const outcomes = Promise.all(['select pg_sleep(10)', 'select 1', 'select 2'].map((q) =>
            c.query(q).then(() => 'answered', () => 'rejected')));
        await sleep(100);
        await conn.query('select pg_terminate_backend($1)', [pid]);
        same((await outcomes).join(), 'rejected,rejected,rejected');
    });
    await check('8 URL options=-c search_path', async () => {
        const u = new URL(databaseUrl());
        u.searchParams.set('options', '-c search_path=pg_catalog -c statement_timeout=1234');
        const c = await connect(u.toString());
        const r = await c.query<{ p: string; t: string }>("select current_setting('search_path') as p, current_setting('statement_timeout') as t");
        await c.close();
        same(r.rows[0].p + '/' + r.rows[0].t, 'pg_catalog/1234ms');
    });
    await check('9 parseTypes: minimal reaches the connection through a URL or a pool', async () => {
        const pool = createPool({ url: databaseUrl(), parseTypes: 'minimal' });
        const r = await pool.query<{ n: unknown }>('select 1.50::numeric as n');
        await pool.end();
        same(typeof r.rows[0].n, 'string');
    });
    await check('9 COPY FROM STDIN fails instead of hanging', async () => {
        await conn.query('create temp table copy_in(a int)');
        same(await within(conn.query('copy copy_in from stdin').then(() => 'answered', (e) => String(e.code)), 2000), '57014');
        same(await within(conn.query('copy copy_in from stdin', []).then(() => 'answered', (e) => String(e.code)), 2000), '57014');
        same(await one('select 1 as v'), 1);
    });
    await conn.close();
}

async function main(): Promise<void> {
    if (process.argv[2] === 'restart') {
        await restart();
    } else {
        await lostConnections();
        await rest();
    }
    console.log(passed + ' passed, ' + failed + ' failed');
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.log('FAIL  crashed -- ' + (e as Error).message); process.exit(1); });
