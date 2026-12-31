// rowMode 'json' gives the bytes of JSON.stringify(rows).
import pg from '../src/pg/index';
import { databaseUrl } from './env';

const QUERIES: string[] = [
    "select g as id, (g*7)::bigint as big, 'customer name '||g as name, (g*1.25)::numeric(12,2) as amount, g%2=0 as active, now() as at, current_date as day, 'note '||g as note from generate_series(1,10000) g",
    "select timestamptz '2024-02-28 23:59:59.123456+00' + g * interval '7919.0137 s' as a, timestamp '1999-12-31' + g * interval '1 day 1.5 s' as b, date '1890-01-01' + g * 37 as c from generate_series(1,3000) g",
    "select chr(g) as c, 'x'||chr(g)||'y' as d from generate_series(1,2200) g where g < 55296",
    "select 'q\"\\\\/ \u4e2d\u6587 \ud83d\ude00 \u2028' as t, '' as e, null as n, null::int as i, null::date as d",
    "select -2147483648 as a, 0::int2 as b, 1.5::float8 as c, 'NaN'::float8 as d, 'Infinity'::float8 as e, '-0'::float8 as f, 1e300::float8 as g, 0.1::float4 as h",
    "select '{\"a\":[1,null,\"x\"]}'::jsonb as j, '[1, 2]'::json as k, array[1,2,null] as l, array['a','b\"c'] as m, interval '1 day 2:03:04.5' as i, point(1,2) as p, '\\x00ff'::bytea as y, gen_random_uuid() is null as u",
    "select timestamptz '1969-12-31 23:59:59.999+05:30' as a, timestamptz '0101-01-01 00:00:00+00' as b, timestamptz '9999-12-31 23:59:59.999+00' as c, timestamptz '10000-01-01 12:00+00' as d, timestamptz '1970-01-01 00:00:00.0009+00' as e, date '0100-01-01' as f, date '0099-01-01' as g",
    "select 'infinity'::timestamptz as a, '-infinity'::date as b, '0044-03-15 BC'::date as c, '12345-01-02'::date as d",
    "select 1 as a, 2 as a, 3 as b", "select 1 as \"2\", 2 as \"1\", 3 as x", "select 1 as \"__proto__\", 2 as \"q\"\"\u4e2d\"",
    "select 1 as x where false", "select from generate_series(1,3)", "select repeat('ab\"', 700000) as big, 1 as one",
];

async function main(): Promise<void> {
    const c = new pg.Client({ connectionString: databaseUrl() });
    await c.connect();
    let bad = 0;
    for (let i = 0; i < QUERIES.length; i++) {
        const want = JSON.stringify((await c.query('begin; ' + QUERIES[i] + '; commit') as unknown as { rows: unknown[] }[])[1].rows);
        const got = (await c.query({ text: QUERIES[i], rowMode: 'json' })).json.toString('utf8');
        const again = i === 0 ? got.replace(/"at":"[^"]*"/g, '') === want.replace(/"at":"[^"]*"/g, '') : got === want;
        if (!again) {
            bad += 1;
            let k = 0;
            while (got.charCodeAt(k) === want.charCodeAt(k)) k += 1;
            console.log('DIFFERENT ' + i + '\n want ' + want.slice(k - 30, k + 80) + '\n got  ' + got.slice(k - 30, k + 80));
        }
    }
    const check = (name: string, got: string, want: string): void => {
        if (got !== want) {
            bad += 1;
            console.log('DIFFERENT ' + name + '\n want ' + want + '\n got  ' + got);
        }
    };
    // Parsers of the application decide what JSON gets; undefined leaves the column out.
    const parsers: Record<number, (s: string) => unknown> = { 23: (s) => (s === '2' ? undefined : { n: Number(s) }), 1114: (s) => s };
    const types = { getTypeParser: (oid: number) => (parsers[oid] !== undefined ? parsers[oid] : (s: string) => s) };
    const custom = await c.query({ text: "select $1::int as a, 2 as b, timestamp '2024-01-02' as c, 'x' as d", values: [1], types: types, rowMode: 'json' });
    check('parsers', custom.json.toString(), '[{"a":{"n":1},"c":"2024-01-02 00:00:00","d":"x"}]');
    check('beside', JSON.stringify([custom.rows, custom.rowCount, custom.command, custom.fields.length]), '[[],1,"SELECT",4]');
    check('no rows', (await c.query({ text: 'set work_mem to default', rowMode: 'json' })).json.toString(), '[]');
    const two = await c.query({ text: "select 1 as a; select 'b' as b", rowMode: 'json' }) as unknown as { json: Buffer }[];
    check('two statements', two[0].json.toString() + two[1].json.toString(), '[{"a":1}][{"b":"b"}]');
    let code = '';
    try { await c.query({ text: 'select 1 / (3 - g) as a from generate_series(1,5) g', rowMode: 'json' }); } catch (e) { code = (e as { code: string }).code; }
    check('error', code, '22012');
    check('afterwards', JSON.stringify((await c.query('select 1 as a')).rows), '[{"a":1}]');
    check('plain results', String('json' in (await c.query('select 1 as a'))), 'false');
    console.log((QUERIES.length + 7 - bad) + ' of ' + (QUERIES.length + 7) + ' passed');
    await c.end();
    process.exit(bad === 0 ? 0 : 1);
}
main().catch((e) => { console.log('crashed\t' + e.stack); process.exit(1); });
