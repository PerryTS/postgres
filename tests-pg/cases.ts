// The comparison with node-postgres: the same calls through a `pg`-shaped module, one line per answer.
// compare.mjs runs this once with the real pg and once with this package and compares the lines.
import { compareStreams } from './cases-streams';
import { databaseUrl, restartServer, sleep, within } from './env';

type Any = any;

function show(v: Any, depth: number = 0): string {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    if (typeof v === 'number') return 'number ' + (Object.is(v, -0) ? '-0' : String(v));
    if (typeof v === 'string') return 'string ' + JSON.stringify(v.length > 200 ? v.slice(0, 60) + '...' + v.length : v);
    if (typeof v !== 'object') return typeof v + ' ' + String(v);
    if (v instanceof Date) return 'Date ' + (isNaN(v.getTime()) ? 'invalid' : v.toISOString());
    if (Buffer.isBuffer(v)) return 'Buffer ' + v.toString('hex');
    if (depth > 6) return '...';
    if (Array.isArray(v)) return '[' + v.map((x) => show(x, depth + 1)).join(', ') + ']';
    const name = v.constructor === undefined || v.constructor === null ? 'no-class' : v.constructor.name;
    const keys = Object.keys(v);
    return name + ' {' + keys.map((k) => k + ': ' + show(v[k], depth + 1)).join(', ') + '}';
}

function showResult(r: Any): string {
    if (Array.isArray(r)) return 'MANY ' + r.map(showResult).join(' || ');
    return 'command ' + r.command + ' rowCount ' + r.rowCount + ' oid ' + r.oid + ' rows ' + show(r.rows)
        + ' fields ' + (r.fields as Any[]).map((f) => [f.name, f.dataTypeID, f.dataTypeSize, f.dataTypeModifier, f.format, f.columnID, f.tableID > 0].join(':')).join(',');
}

const ERROR_FIELDS = ['name', 'severity', 'code', 'detail', 'hint', 'position', 'internalPosition', 'internalQuery',
    'where', 'schema', 'table', 'column', 'dataType', 'constraint', 'routine', 'length'];

function showError(e: Any): string {
    if (e === null || e === undefined) return 'ERR ' + e;
    const parts: string[] = [];
    for (let i = 0; i < ERROR_FIELDS.length; i++) {
        const v = e[ERROR_FIELDS[i]];
        if (typeof v === 'number' && ERROR_FIELDS[i] === 'column') continue; // Bun: a position in the source
        // The number in the name of the temporary schema counts in the length.
        if (ERROR_FIELDS[i] === 'length' && String(e.schema).startsWith('pg_temp_')) {
            parts.push('length=' + (v - String(e.schema).length));
            continue;
        }
        if (v !== undefined && !(ERROR_FIELDS[i] === 'name' && v === 'Error')) parts.push(ERROR_FIELDS[i] + '=' + String(v).replace(/^pg_temp_\d+$/, 'pg_temp_N'));
    }
    // JavaScript engines word their own errors differently; the class is what matters.
    const message = e instanceof SyntaxError ? 'SyntaxError' : e.message;
    return 'ERR ' + message + ' {' + parts.join('; ') + '} isError ' + (e instanceof Error);
}

/** D is the module under test: { Pool, Client, types, ... }. */
export async function compare(D: Any, group: string): Promise<void> {
    const url = databaseUrl();
    const line = (name: string, value: string): void => { console.log(name + '\t' + value.split('\n').join('\\n')); };
    const step = async (name: string, f: () => Promise<Any>): Promise<void> => {
        let out = '';
        try {
            const v = await within(f(), 8000);
            out = typeof v === 'string' ? v : show(v);
        } catch (e) {
            out = showError(e);
        }
        line(name, out);
    };
    const open = (extra: Any = {}): Any => {
        const p = new D.Pool({ connectionString: url, max: 2, ...extra });
        if (typeof p.on === 'function') p.on('error', () => {});
        return p;
    };

    if (group === 'values') {
        const p = open({ max: 1 });
        await p.query("set timezone to 'Asia/Taipei'");
        const v = (name: string, text: string, params?: Any[]): Promise<void> =>
            step(name, async () => showResult(await p.query(text, params)));
        const sel = (expr: string): Promise<void> => v(expr, 'select ' + expr + ' as v');
        const exprs = [
            'count(*)', 'sum(1)', 'avg(2)', '1::int2', '-5::int4', '9007199254740993::int8', '(-9007199254740993)::int8',
            '1234.50::numeric(10,2)', "'NaN'::numeric", "'Infinity'::numeric", '1e30::numeric', '1.5::float4', '0.1::float8', "'NaN'::float8", "'-Infinity'::float8", "'-0'::float8", '5::oid',
            'true', 'false', 'null::int', 'null::text[]', "''", "'繁體中文 😀'", "'x'::char(3)", "'a'::\"char\"", "'n'::name", "'u'::varchar(5)", "'12.50'::money",
            "'\\x00ff5c'::bytea", "''::bytea", "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid",
            "'{\"a\":[1,null,\"x\"]}'::json", "'{\"a\":1.50}'::jsonb", "'null'::jsonb", "'5'::json", "'\"s\"'::jsonb",
            "'2026-12-31'::date", "'0044-03-15 BC'::date", "'0099-01-02'::date", "'12026-01-02'::date", "'infinity'::date", "'-infinity'::date", "'1950-06-01'::date",
            "'2026-12-31 08:00'::timestamp", "'2026-12-31 08:00:00.123456'::timestamp", "'2026-03-08 02:30:00'::timestamp", "'infinity'::timestamp", "'0044-03-15 12:00 BC'::timestamp", "'0001-01-01 00:00'::timestamp",
            "'2026-12-31 08:00:00.123+08'::timestamptz", "'2026-12-31 08:00:00.999999+08'::timestamptz", "'1900-01-01 00:00:00+00'::timestamptz", "'-infinity'::timestamptz", "'0044-03-15 12:00+00 BC'::timestamptz", "'12026-01-02 00:00+00'::timestamptz",
            "'08:09:10.5'::time", "'08:09:10+05:30'::timetz",
            "'1 day 2 hours'::interval", "'0'::interval", "'-1 year 2 mons -3 days -04:05:06.789'::interval", "'1.000001 seconds'::interval", "'100:00:00'::interval", "'-00:00:00.5'::interval",
            "'10.0.0.1'::inet", "'10.0.0.0/8'::cidr", "'08:00:2b:01:02:03'::macaddr", "'[1,5)'::int4range", "'(1.5,-2)'::point", "'<(1,2),3>'::circle", "'((0,0),(1,1))'::box", "b'101'", "'<a/>'::xml", "to_tsvector('english', 'a big cat')", 'row(1, \'a b\')',
            "array['a', 'b c', null, 'NULL', '', '{q}', 'x\"y\\z']", 'array[1, null, 3]', 'array[1::int8, 9007199254740993]', 'array[1.50::numeric, 2]', 'array[1.5::float8]', 'array[true, false, null]', "array['\\x00ff'::bytea]", "'{}'::int[]", 'array[[1,2],[3,4]]', "array[array['a','b'],array['c','d']]", "'[2:3]={7,8}'::int[]",
            "array['2026-12-31'::date, null]", "array['2026-12-31 08:00'::timestamp]", "array['2026-12-31 08:00+08'::timestamptz]", "array['1 day'::interval]", "array['08:00'::time]", "array['{\"a\":1}'::json]", "array['{\"a\":[1,2]}'::jsonb, null]", "array['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid]", "array['10.0.0.1'::inet]", "array['(1,2)'::point]", "array['n'::name]", "array['v'::varchar]", "array['c'::char(2)]", 'array[5::oid]', "array['1'::money]", "array['08:00+01'::timetz]", "array['10.0.0.0/8'::cidr]", "array['[1,2]'::numrange]",
        ];
        for (let i = 0; i < exprs.length; i++) await sel(exprs[i]);
        await v('no columns', 'select');
        await v('same name twice', 'select 1 as a, 2 as b, 3 as a');
        await v('odd names', 'select 1 as "?column?", 2 as "a b", 3 as "1", 4 as "quote\'""", 5 as "0", 6 as "繁體"');
        await v('name __proto__', 'select 1 as "__proto__", 2 as "constructor", 3 as "toString"');
        await step('row is a plain object', async () => {
            const r = (await p.query('select 1 as a')).rows[0];
            return [Object.getPrototypeOf(r) === Object.prototype, JSON.stringify(r), Object.keys(r).join()].join();
        });
        await step('JSON.stringify of a count', async () => JSON.stringify((await p.query('select count(*) from generate_series(1,5)')).rows));
        await v('5000 rows', 'select sum(length(t)) from (select repeat(g::text, 3) as t from generate_series(1,5000) g) x');
        await step('5000 rows in order', async () => {
            const r = await p.query("select g as id, g::int8 as big, (g*1.25)::numeric(12,2) as amount, 'n '||g as name, g%2=0 as even, now() as at, null as nothing from generate_series(1,5000) g");
            let bad = 0;
            for (let i = 0; i < r.rows.length; i++) {
                const row = r.rows[i];
                if (row.id !== i + 1 || row.big !== String(i + 1) || Number(row.amount) !== (i + 1) * 1.25 || row.name !== 'n ' + (i + 1)
                    || row.even !== ((i + 1) % 2 === 0) || !(row.at instanceof Date) || row.nothing !== null) bad += 1;
            }
            return r.rows.length + ' rows, ' + bad + ' bad, ' + show(r.rows[4999].amount);
        });
        await step('3 MB value', async () => {
            const r = await p.query("select repeat('繁x', 1000000) as v");
            return r.rows[0].v.length + r.rows[0].v.slice(-4);
        });
        await p.query("set datestyle to 'German'");
        await v('datestyle German date', "select '2026-12-31'::date as v");
        await p.query("set datestyle to 'ISO'");
        await p.query("set intervalstyle to 'iso_8601'");
        await v('intervalstyle iso_8601', "select '0'::interval as v");
        await p.end();
    }

    if (group === 'params') {
        const p = open({ max: 1 });
        await p.query("set timezone to 'Asia/Taipei'");
        const v = (name: string, text: string, params: Any): Promise<void> =>
            step(name, async () => showResult(await p.query(text, params)));
        const date = new Date('2026-12-31T00:00:00.123Z');
        await v('string for int', 'select $1::int + 1 as v', ['41']);
        await v('number for numeric', 'select $1::numeric * 2 as v', [1.5]);
        await v('number for text', 'select $1::text as v', [5]);
        await v('big and small numbers', 'select $1::float8 as a, $2::float8 as b, $3::text as c', [1e21, 1e-7, -0]);
        await v('NaN', 'select $1::float8 as v', [NaN]);
        await v('bigint', 'select $1::int8 as v', [9007199254740993n]);
        await v('bool', 'select $1::boolean as v', [false]);
        await v('bool as text', 'select $1::text as v', [true]);
        await v('null', 'select $1::text is null as v', [null]);
        await v('undefined', 'select $1::text is null as v', [undefined]);
        await v('Date to timestamptz', 'select $1::timestamptz as v', [date]);
        await v('Date to timestamp', 'select $1::timestamp::text as v', [date]);
        await v('Date to date', 'select $1::date::text as v', [date]);
        await v('Date as text', 'select $1::text as v', [date]);
        await v('Date year 50', 'select $1::text as v', [new Date(Date.UTC(1950, 5, 1) - 1900 * 31556952000)]);
        await v('Date before Christ', 'select $1::text as v', [new Date(-7e13)]);
        await v('Date in 1883', 'select $1::text as v', [new Date(-2717640000000)]);
        await v('int array', 'select 2 = any($1::int[]) as v', [[1, 2]]);
        await v('text array', 'select $1::text[] as v', [['a', 'b,"c', '\\', '', null, undefined, 'NULL', '{}', ' s ', '繁體']]);
        await v('array as text', 'select $1::text as v', [['a', 1, true, null, 'q"', 2.5]]);
        await v('nested array', 'select $1::int[] as v', [[[1, 2], [3, 4]]]);
        await v('empty array', 'select $1::int[] as v', [[]]);
        await v('Date array', 'select $1::timestamptz[] as v', [[date, null]]);
        await v('Buffer array', 'select $1::bytea[] as v', [[Buffer.from([0, 255, 92]), new Uint8Array([1, 2])]]);
        await v('object array to jsonb[]', 'select $1::jsonb[] as v', [[{ a: 1 }, { b: ['x', '"'] }]]);
        await v('object to jsonb', 'select $1::jsonb as v', [{ a: '繁體', b: [1, null], c: { d: date } }]);
        await v('object as text', 'select $1::text as v', [{ a: 1, u: undefined }]);
        await v('array to jsonb', 'select $1::jsonb as v', [[1, 2]]);
        await v('string to jsonb', 'select $1::jsonb as v', ['{"a":2}']);
        await v('Map', 'select $1::text as v', [new Map([[1, 2]])]);
        await v('object with toString', 'select $1::text as v', [{ x: 1, toString: () => 'custom' }]);
        await v('toPostgres', 'select $1::text as v', [{ toPostgres: () => [1, 2] }]);
        await v('toPostgres with prepareValue', 'select $1::text as v', [{ toPostgres: (prepare: Any) => prepare({ a: 1 }) }]);
        await step('toPostgres circular', async () => {
            const a: Any = { toPostgres: (): Any => a, toString: () => 'circle' };
            return showResult(await p.query('select $1::text as v', [a]));
        });
        await step('after a parameter that throws', async () => showResult(await p.query('select 1 as a')));
        await v('Buffer', 'select $1::bytea as v', [Buffer.from([0, 1, 128, 255, 92])]);
        await v('Uint8Array', 'select $1::bytea as v', [new Uint8Array([0, 200])]);
        await v('DataView', 'select $1::bytea as v', [new DataView(new Uint8Array([9, 8, 7]).buffer, 1)]);
        await v('interval back in', 'select $1::interval::text as v', [(await p.query("select '1 year -2 days 03:04:05.678'::interval as v")).rows[0].v]);
        await v('untyped limit', 'select x from generate_series(1,9) x limit $1', [3]);
        await v('untyped compare', 'select x from generate_series(1,9) x where x = $1', [7]);
        await v('3 MB parameter', 'select md5($1) as v', ['y'.repeat(3000000)]);
        await v('repeated parameter', 'select $1::int as a, $1::int + $2::int as b', [1, 2]);
        await v('too few parameters', 'select $1::int, $2::int', [1]);
        await v('too many parameters', 'select $1::int', [1, 2]);
        await v('zero byte in text', 'select $1::text', ['a\u0000b']);
        await v('values not an array', 'select $1::int', 'abc');
        await v('empty values', 'select 1 as a; select 2 as b', []);
        await p.end();
    }

    if (group === 'results') {
        const pool = open({ max: 1 });
        // One client throughout: pg's pool drops a client whose query failed, and temporary tables with it.
        const p = typeof pool.connect === 'function' ? await pool.connect() : pool;
        const v = (name: string, q: Any, params?: Any): Promise<void> =>
            step(name, async () => showResult(await p.query(q, params)));
        await v('create', 'create temp table t(id serial primary key, u text unique, n int not null default 0 check (n < 100))');
        await v('create index', 'create index on t(n)');
        await v('insert returning', 'insert into t(u) values($1) returning id, u', ['a']);
        await v('insert 3', "insert into t(u) values('b'),('c'),('d')");
        await v('update', 'update t set n = 1 where u <> $1', ['a']);
        await v('update none', 'update t set n = 1 where false');
        await v('delete', "delete from t where u = 'd'");
        await v('select none', 'select * from t where false');
        await v('merge', "merge into t using (values ('a')) s(u) on t.u = s.u when matched then update set n = 5");
        await v('create table as', 'create temp table t2 as select 1 as a union all select 2');
        await v('select into', 'select 3 as z into temp t3');
        await v('with', 'with x as (update t set n = 2 returning *) select count(*)::int as c from x');
        await v('empty', '');
        await v('comment only', '-- nothing');
        await v('only semicolons', ';;');
        await v('several statements', 'select 1 as a; insert into t2 values (9); select \'x\' as b, 2 as c; begin; commit');
        await v('several, one fails', 'select 1 as a; selec; select 2');
        await v('after it', 'select 1 as a');
        await v('do block', 'do $$ begin perform 1; end $$');
        await v('truncate', 'truncate t2');
        await v('explain', { text: 'explain (costs off) select 1' });
        await v('show', 'show server_encoding');
        await v('query object', { text: 'select $1::int as a', values: [4] });
        await v('query object and values', { text: 'select $1::int as a' }, [5]);
        await v('rowMode array', { text: 'select 1 as a, 2 as a, null as b', rowMode: 'array' });
        await v('types on the query', { text: 'select 1 as a, 2::int8 as b', types: { getTypeParser: (oid: number) => (s: string) => oid + '<' + s + '>' } });
        await v('named', { name: 'by-name', text: 'select $1::int as a', values: [1] });
        await v('named again', { name: 'by-name', text: 'select $1::int as a', values: [2] });
        await v('named without text', { name: 'by-name', values: [3] });
        await v('named, other text', { name: 'by-name', text: 'select $1::text as a', values: [2] });
        await v('named, no values', { name: 'no-values', text: 'select 7 as a' });
        await v('named with an error', { name: 'bad', text: 'selec' });
        await v('named with an error again', { name: 'bad', text: 'select 1 as fine' });
        await v('queryMode extended', { text: 'select 1 as a; select 2 as b', queryMode: 'extended' });
        await v('null query', null);
        await v('no text', {});
        await v('copy from stdin', 'copy t from stdin');
        await v('copy to stdout', 'copy (select 1) to stdout');
        await v('after copy', 'select 1 as a');
        // One 'ready' too many after a refused COPY would end the next query early.
        // (Simple queries only: with parameters, pg itself never comes back from this.)
        for (let i = 0; i < 20; i++) {
            await p.query('copy t from stdin').catch(() => {});
            await v('after refused copy ' + i, 'select ' + i + ' as a');
        }
        await v('unique', "insert into t(u) values($1)", ['a']);
        await v('not null', 'insert into t(u, n) values($1, null)', ['q']);
        await v('check', 'insert into t(u, n) values($1, 100)', ['q']);
        await v('syntax', 'select * frm t');
        await v('missing table', 'select * from no_such_table');
        await v('missing column', 'select nope from t');
        await v('bad cast', "select 'x'::int");
        await v('divide by zero', 'select 1/0');
        await v('raise', "do $$ begin raise exception 'custom %', 1 using errcode = 'P0042', detail = 'd', hint = 'h', constraint = 'c', table = 't', column = 'k', datatype = 'dt', schema = 's'; end $$");
        await v('error inside a function', 'do $$ begin execute \'selec\'; end $$');
        await v('error in the middle of rows', 'select 10 / (3 - g) as a from generate_series(1, 5) g');
        await v('after errors', 'select 1 as a');
        await step('error is a DatabaseError', async () => {
            try { await p.query('selec'); } catch (e) { return String(e instanceof D.DatabaseError); }
            return 'no error';
        });
        await step('parser that throws', async () => showResult(await p.query({ text: "select 1 as a union all select 2", types: { getTypeParser: () => (s: string) => { throw new Error('parser ' + s); } } })));
        await v('after a parser that throws', 'select 1 as a');
        await step('callback', () => new Promise((resolve) => { p.query('select $1::int as a', [6], (e: Any, r: Any) => resolve(e ? showError(e) : showResult(r))); }));
        await step('callback without values', () => new Promise((resolve) => { p.query('select 7 as a', (e: Any, r: Any) => resolve(e ? showError(e) : showResult(r))); }));
        await step('callback error', () => new Promise((resolve) => { p.query('selec', (e: Any, r: Any) => resolve(showError(e) + ' ' + show(r))); }));
        if (p !== pool) p.release();
        await pool.end();
    }

    if (group === 'types') {
        const int8 = D.types.getTypeParser(20);
        await step('getTypeParser', async () => [show(int8('5')), show(D.types.getTypeParser(1700, 'text')('1.50')), show(D.types.getTypeParser(999999)('q')), show(D.types.getTypeParser(1082)('2026-12-31')), show(D.types.getTypeParser(1184)('2026-12-31 00:00:00+00'))].join());
        await step('builtins', async () => [D.types.builtins.INT8, D.types.builtins.NUMERIC, D.types.builtins.TIMESTAMPTZ, D.types.builtins.JSONB, Object.keys(D.types.builtins).length].join());
        const p = open({ max: 1 });
        const q = async (): Promise<string> => show((await p.query("select 5::int8 as a, '2026-12-31'::date as d, array[1::int8] as r, 1.5::numeric as n")).rows);
        D.types.setTypeParser(20, (s: string) => Number(s));
        D.types.setTypeParser(1700, 'text', (s: string) => 'n' + s);
        await step('setTypeParser', q);
        D.types.setTypeParser(20, int8);
        D.types.setTypeParser(1700, (s: string) => s);
        await step('put back', q);
        await step('parser that refuses', async () => {
            D.types.setTypeParser(20, () => { throw new Error('Integer exceeds safe range'); });
            try { return await q(); } finally { D.types.setTypeParser(20, int8); }
        });
        await step('client.setTypeParser', async () => {
            const c = await p.connect();
            c.setTypeParser(20, (s: string) => 'c' + s);
            const own = show((await c.query('select 5::int8 as a')).rows);
            c.release();
            return own;
        });
        await p.end();
        const p2 = open({ types: { getTypeParser: (oid: number, format: string) => (s: string) => oid + format + s } });
        await step('types on the pool', async () => show((await p2.query('select 5::int8 as a')).rows));
        await p2.end();
        await step('escape', async () => [D.escapeIdentifier('a"b'), D.escapeLiteral("a'b\\c"), D.escapeLiteral('x')].join(' '));
    }

    if (group === 'pool') {
        const p = open({ max: 2, application_name: 'from pool' });
        await step('counts at the start', async () => [p.totalCount, p.idleCount, p.waitingCount].join());
        const events: string[] = [];
        for (const e of ['connect', 'acquire', 'release', 'remove']) p.on(e, () => events.push(e));
        const c = await p.connect();
        await step('client from pool', async () => [typeof c.query, typeof c.release, typeof c.on, typeof c.processID, c instanceof D.Client, p instanceof D.Pool].join());
        await step('transaction', async () => {
            const out: string[] = [];
            await c.query('create temp table tx(a int)');
            out.push(show(c.getTransactionStatus()));
            out.push(showResult(await c.query('BEGIN')), c.getTransactionStatus());
            await c.query('insert into tx values (1)');
            out.push(showResult(await c.query('ROLLBACK')), c.getTransactionStatus());
            await c.query('BEGIN');
            await c.query('insert into tx values (2)');
            await c.query('SAVEPOINT s');
            await c.query('selec').catch((e: Any) => out.push(e.code));
            await c.query('select 1').catch((e: Any) => out.push(showError(e)));
            await sleep(150); // the new status follows the error, sometimes in another packet
            out.push(c.getTransactionStatus());
            await c.query('ROLLBACK TO s');
            out.push(showResult(await c.query('COMMIT')), c.getTransactionStatus());
            out.push(show((await c.query('select * from tx')).rows));
            return out.join(' / ');
        });
        await step('commit after an error', async () => {
            await c.query('BEGIN');
            await c.query('selec').catch(() => {});
            return showResult(await c.query('COMMIT'));
        });
        await step('two at once on one client', async () => {
            const rs = await Promise.all([c.query('select 1 as a'), c.query('select $1::int as a', [2]), c.query('selec').catch((e: Any) => e), c.query('select 3 as a')]);
            return [rs[0].rows[0].a, rs[1].rows[0].a, rs[2].code, rs[3].rows[0].a].join();
        });
        await step('counts in use', async () => [p.totalCount, p.idleCount, p.waitingCount].join());
        const c2 = await p.connect();
        const third = p.connect();
        await step('counts with one waiting', async () => [p.totalCount, p.idleCount, p.waitingCount].join());
        c.release();
        const c3 = await third;
        await step('waiter gets the released client', async () => String(c3 === c));
        c2.release(new Error('broken'));
        await sleep(150);
        await step('release(error) removes the client', async () => [p.totalCount, p.idleCount, p.waitingCount].join());
        c3.release();
        await step('release twice', async () => { c3.release(); return 'no error'; });
        await step('listeners on a client', async () => {
            const x = await p.connect();
            const seen: string[] = [];
            const onNotice = (n: Any): void => { seen.push('notice ' + n.message + ' ' + n.severity + ' ' + n.code + ' ' + n.name); };
            x.on('notice', onNotice);
            // Other runs share the database, and with it the channel.
            x.on('notification', (n: Any) => { if (n.processId === x.processID) seen.push('notification ' + n.channel + ' ' + n.payload + ' ' + n.name); });
            await x.query("do $$ begin raise notice 'hello %', 1; raise warning 'careful'; end $$");
            await x.query('listen ch');
            await x.query("notify ch, 'data'");
            await sleep(150);
            x.removeListener('notice', onNotice);
            await x.query("do $$ begin raise notice 'not seen'; end $$");
            x.removeAllListeners('notification');
            await x.query('unlisten *');
            x.release();
            return seen.join(' / ');
        });
        await step('connect with a callback', () => new Promise((resolve) => {
            p.connect((e: Any, client: Any, done: Any) => {
                client.query('select 1 as a', (e2: Any, r: Any) => { done(); resolve(show(e) + showResult(r)); });
            });
        }));
        await step('50 at once', async () => (await Promise.all(Array.from({ length: 50 }, (_x, i) => p.query('select $1::int as a', [i])))).map((r: Any) => r.rows[0].a).join());
        await step('counts after', async () => [p.totalCount, p.idleCount, p.waitingCount].join());
        await step('events', async () => {
            // 'remove' comes when the socket has closed, before or after what others do meanwhile.
            await sleep(150);
            const removed = events.filter((e) => e === 'remove').length;
            return events.filter((e) => e !== 'remove').slice(0, 11).join() + ' removed ' + removed;
        });
        await step('settings', async () => show((await p.query("select current_setting('application_name') as a")).rows));
        await step('end', async () => show(await p.end()));
        await step('counts after end', async () => [p.totalCount, p.idleCount, p.waitingCount, p.ending, p.ended].join());
        await step('query after end', async () => showResult(await p.query('select 1')));
        await step('end twice', async () => show(await p.end()));

        const s = open({ statement_timeout: 600, lock_timeout: 300, idle_in_transaction_session_timeout: 4000, options: '-c search_path=pg_catalog' });
        await step('statement_timeout', async () => showResult(await s.query('select pg_sleep(3)')));
        await step('settings from options', async () => show((await s.query("select current_setting('statement_timeout') as s, current_setting('lock_timeout') as l, current_setting('idle_in_transaction_session_timeout') as i, current_setting('search_path') as p")).rows));
        await s.end();
        const u = new URL(url);
        u.searchParams.set('options', '-c search_path=pg_catalog');
        u.searchParams.set('application_name', 'from url');
        const s2 = open({ connectionString: u.toString(), application_name: 'loses' });
        await step('settings from the URL', async () => show((await s2.query("select current_setting('search_path') as p, current_setting('application_name') as a")).rows));
        await s2.end();
        const s3 = open({ query_timeout: 500, max: 1 });
        await step('query_timeout', async () => showResult(await s3.query('select pg_sleep(1)')));
        await step('after query_timeout', async () => showResult(await s3.query('select 1 as a')));
        await s3.end();
        const s4 = open({ max: 1 });
        await step('query_timeout on one query', async () => showResult(await s4.query({ text: 'select pg_sleep(1)', query_timeout: 100 })));
        await step('timeout while waiting for a client', async () => {
            const w = open({ max: 1, connectionTimeoutMillis: 1000 });
            const held = await w.connect();
            try { await w.connect(); return 'connected'; } catch (e) { return showError(e); } finally { held.release(); await w.end(); }
        });
        await s4.end();
        const s5 = open({ max: 1, idleTimeoutMillis: 50 });
        await step('idleTimeoutMillis', async () => {
            await s5.query('select 1');
            const before = s5.totalCount;
            await sleep(200);
            const after = s5.totalCount;
            return before + ' then ' + after + ' then ' + show((await s5.query('select 1 as a')).rows);
        });
        await s5.end();
        const s6 = open({ max: 1, maxUses: 2 });
        await step('maxUses', async () => {
            const pids: number[] = [];
            for (let i = 0; i < 4; i++) pids.push((await s6.query('select pg_backend_pid() as p')).rows[0].p);
            return [pids[0] === pids[1], pids[1] === pids[2], pids[2] === pids[3]].join();
        });
        await s6.end();
        await step('unknown database', async () => {
            const bad = open({ connectionString: undefined, host: new URL(url).hostname, port: Number(new URL(url).port), user: 'postgres', password: new URL(url).password, database: 'no_such_db', max: 1 });
            const all = await Promise.all([1, 2, 3].map(() => bad.query('select 1').then(() => 'answered', showError)));
            const counts = [bad.totalCount, bad.idleCount, bad.waitingCount].join();
            await bad.end();
            return all.join(' / ') + ' / ' + counts;
        });
        await step('refused', async () => {
            const bad = open({ connectionString: 'postgres://postgres@127.0.0.1:1/x' });
            try { return showResult(await bad.query('select 1')); } catch (e) { return (e as Any).code + ' ' + (e as Any).syscall; } finally { await bad.end(); }
        });
        await step('onConnect', async () => {
            const h = open({ onConnect: async (client: Any) => { await client.query("set application_name to 'hooked'"); } });
            const r = show((await h.query("select current_setting('application_name') as a")).rows);
            await h.end();
            return r;
        });
        await step('pool emits like any EventEmitter', async () => {
            const e = new D.Pool({ connectionString: url });
            const got: string[] = [];
            e.on('error', (err: Any) => got.push(err.message));
            e.once('x', () => got.push('x'));
            e.emit('error', new Error('m'));
            e.emit('x'); e.emit('x');
            const n = e.listenerCount('error');
            await e.end();
            return got.join() + n;
        });
    }

    if (group === 'client') {
        await step('connect, query, end', async () => {
            const c = new D.Client({ connectionString: url });
            const seen: string[] = [];
            for (const e of ['connect', 'end', 'drain', 'error']) c.on(e, () => seen.push(e));
            const early = c.query('select 0 as a');
            const got = await c.connect();
            await early;
            const r = showResult(await c.query('select 1 as a'));
            await c.end();
            await sleep(20);
            const late = await c.query('select 2').then(showResult, showError);
            return [got === undefined || got === c, r, seen.join(), late].join(' / ');
        });
        await step('connect twice', async () => {
            const c = new D.Client(url);
            await c.connect();
            try { await c.connect(); return 'connected'; } finally { await c.end(); }
        });
        await step('end without connect', async () => show(await new D.Client(url).end()));
        await step('callbacks', () => new Promise((resolve) => {
            const c = new D.Client(url);
            c.connect((e: Any) => {
                c.query('select 1 as a', (e2: Any, r: Any) => { c.end(() => resolve([show(e ?? null), show(e2), showResult(r)].join(' / '))); });
            });
        }));
        await step('fields', async () => {
            const u = new URL(url);
            const c = new D.Client({ host: u.hostname, port: Number(u.port), user: decodeURIComponent(u.username), database: 'postgres', password: decodeURIComponent(u.password) });
            return [c.host === u.hostname, c.port === Number(u.port), c.user === decodeURIComponent(u.username), c.database, Object.keys(c).includes('password')].join();
        });
        await step('password function', async () => {
            const u = new URL(url);
            let asked = 0;
            const c = new D.Client({ host: u.hostname, port: Number(u.port), user: 'postgres', database: 'postgres', password: async () => { asked += 1; return decodeURIComponent(u.password); } });
            await c.connect();
            const r = showResult(await c.query('select 1 as a'));
            await c.end();
            return r;
        });
        await step('end during a query', async () => {
            const c = new D.Client(url);
            c.on('error', () => {});
            await c.connect();
            const running = c.query('select pg_sleep(5)').then(showResult, showError);
            const queued = c.query('select 1').then(showResult, showError);
            await sleep(150);
            await c.end();
            return [await running, await queued].join(' / ');
        });
        await step('connection lost during a query', async () => {
            const c = new D.Client(url);
            const other = open();
            const errors: string[] = [];
            c.on('error', (e: Any) => errors.push(showError(e)));
            c.on('end', () => errors.push('end'));
            await c.connect();
            const running = c.query('select pg_sleep(5)').then(showResult, showError);
            const queued = c.query('select 1').then(showResult, showError);
            await sleep(150);
            await other.query('select pg_terminate_backend($1)', [c.processID]);
            const out = [await running, await queued];
            await sleep(150);
            const after = await c.query('select 1').then(showResult, showError);
            await other.end();
            await c.end();
            return out.concat(errors, [after]).join(' / ');
        });
        await step('connection lost while idle', async () => {
            const c = new D.Client(url);
            const other = open();
            const errors: string[] = [];
            c.on('error', (e: Any) => errors.push(showError(e)));
            await c.connect();
            await other.query('select pg_terminate_backend($1)', [c.processID]);
            await sleep(100);
            const after = await c.query('select 1').then(showResult, showError);
            await other.end();
            await c.end();
            return errors.concat([after]).join(' / ');
        });
        await step('two clients, one listens', async () => {
            const a = new D.Client(url);
            const b = new D.Client(url);
            await a.connect();
            await b.connect();
            const heard = new Promise((resolve) => { a.once('notification', (n: Any) => resolve(n.channel + n.payload)); });
            await a.query('listen "Two"');
            await b.query("select pg_notify('Two', '繁體')");
            const r = await heard;
            await a.end();
            await b.end();
            return String(r);
        });
    }

    if (group === 'api') {
        const listen = (q: Any): Promise<string> => new Promise((resolve) => {
            const seen: string[] = [];
            q.on('row', (row: Any, result: Any) => { seen.push('row ' + show(row)); result.addRow(row); });
            q.on('error', (e: Any) => { seen.push(showError(e)); resolve(seen.join(' | ')); });
            q.on('end', (r: Any) => { seen.push('end ' + showResult(r)); resolve(seen.join(' | ')); });
        });
        const c = new D.Client(url);
        await c.connect();
        await step('Query, events', () => listen(c.query(new D.Query('select g, g::text as t from generate_series(1,3) g'))));
        await step('Query, values', () => listen(c.query(new D.Query('select $1::int as a', [5]))));
        await step('Query, config, arrays', () => listen(c.query(new D.Query({ text: 'select $1::int as a, 2 as b', values: [5], rowMode: 'array' }))));
        await step('Query, named, twice', async () => [await listen(c.query(new D.Query({ name: 'n1', text: 'select 1 as a' }))), await listen(c.query(new D.Query({ name: 'n1', text: 'select 1 as a' })))].join(' ; '));
        await step('Query, error event', () => listen(c.query(new D.Query('select nope'))));
        await step('Query, two statements', () => listen(c.query(new D.Query('select 1 as a; select 2 as b'))));
        await step('Query, its callback', () => new Promise((resolve) => { c.query(new D.Query('select 1 as a', (e: Any, r: Any) => resolve(e ? showError(e) : showResult(r)))); }));
        await step('Query, callback of query()', () => new Promise((resolve) => { c.query(new D.Query('select 1 as a'), (e: Any, r: Any) => resolve(e ? showError(e) : showResult(r))); }));
        await step('Query, callback and error', () => new Promise((resolve) => { c.query(new D.Query('selec', (e: Any, r: Any) => resolve(showError(e) + show(r)))); }));
        await step('Query is returned', async () => { const q = new D.Query('select 1'); const same = c.query(q) === q; await c.query('select 2'); return same; });
        await step('Query without a row listener keeps rows', () => new Promise((resolve) => { const q = c.query(new D.Query('select 1 as a')); q.on('end', (r: Any) => resolve(showResult(r))); }));
        await step('Query properties', async () => { const q = new D.Query({ text: 'select $1', values: [1], name: 'x' }); return [q.text, show(q.values), q.name, D.Client.Query === D.Query].join(); });
        await step('drain after two queries that cannot be sent', () => new Promise((resolve) => {
            c.query({ text: {} }, (first: Any) => {
                c.query({}, (second: Any) => { c.once('drain', () => resolve(showError(first) + ' ' + showError(second))); });
            });
        }));
        await step('named query without text', async () => showResult(await c.query({ name: 'empty', text: null })));
        await c.end();
        await step('end twice', async () => { const x = new D.Client(url); await x.connect(); const first = x.end(); await x.end(); await first; return 'ended'; });
        await step('end before connect', async () => { const x = new D.Client(url); await x.end(); await x.connect(); await x.end(); return 'connected and ended'; });
        await step('end while connecting, nobody waits', async () => { const x = new D.Client(url); x.connect(); x.end(); await sleep(300); return 'nothing thrown'; });
        await step('query and end in the connect callback', async () => {
            const x = new D.Client(url);
            const table = 'never_' + process.pid;
            const seen = await new Promise((resolve) => {
                x.connect(() => {
                    x.query('create table ' + table + ' (a int)', (e: Any) => resolve(e ? showError(e) : 'done'));
                    x.end();
                });
            });
            const y = new D.Client(url);
            await y.connect();
            await sleep(100);
            const made = (await y.query('select to_regclass($1) as t', [table])).rows[0].t;
            await y.query('drop table if exists ' + table);
            await y.end();
            return seen + ' ' + show(made);
        });
        await step('pipeline, end waits', async () => { const x = new D.Client({ connectionString: url, pipeline: true }); await x.connect(); const q = [x.query('select 1 as a'), x.query('select 2 as a')]; const e = x.end(); const r = await Promise.all(q); await e; return [x.pipeline, r[0].rows[0].a, r[1].rows[0].a].join(); });
        class Own<T> extends Promise<T> {}
        await step('Promise option', async () => {
            const x = new D.Client({ connectionString: url, Promise: Own });
            const a = x.connect(); await a; const b = x.query('select 1'); await b; const e = x.end(); await e;
            const p = new D.Pool({ connectionString: url, Promise: Own });
            const f = p.query('select 1'); await f; const g = p.connect(); (await g).release(); const h = p.end(); await h;
            return [a, b, e, f, g, h].map((v) => v instanceof Own).join();
        });
        await step('defaults', async () => Object.keys(D.defaults).sort().map((k) => k + ' ' + show(D.defaults[k])).join());
        await step('defaults.parseInt8', async () => {
            const p = new D.Pool({ connectionString: url, max: 1 });
            const q = "select 5::int8 as a, '{1,2}'::int8[] as b";
            const rows: Any[] = [];
            D.defaults.parseInt8 = true;
            rows.push((await p.query(q)).rows);
            D.defaults.parseInt8 = false;
            rows.push((await p.query(q)).rows);
            await p.end();
            return show(rows);
        });
        await step('defaults.statement_timeout', async () => {
            D.defaults.statement_timeout = 1234;
            const x = new D.Client(url);
            D.defaults.statement_timeout = false;
            await x.connect();
            const r = (await x.query('show statement_timeout')).rows;
            await x.end();
            return show(r);
        });
        await step('a private key does not show', async () => {
            const ssl = { key: 'SECRET' };
            const p = new D.Pool({ ssl: ssl });
            const x = new D.Client({ ssl: { key: 'SECRET' } });
            return [JSON.stringify(p).includes('SECRET'), JSON.stringify(x).includes('SECRET'), p.options.ssl.key, x.connectionParameters.ssl.key].join();
        });
        await step('sslnegotiation, wrong', async () => new D.Client({ sslnegotiation: 'maybe', ssl: true }));
        await step('sslnegotiation, no ssl', async () => new D.Client({ sslnegotiation: 'direct' }));
        await step('pool log', async () => {
            const said: string[] = [];
            const p = new D.Pool({ connectionString: url, max: 1, maxUses: 1, log: (m: string) => { said.push(m); } });
            await p.query('select 1');
            await p.end();
            return ['connecting new client', 'new client connected', 'dispatching query', 'query dispatched', 'remove expended client', 'ending'].map((m) => said.includes(m)).join();
        });
        await step('pool verify', async () => {
            let calls = 0;
            const p = new D.Pool({ connectionString: url, max: 1, verify: (v: Any, done: Any) => { calls += 1; v.query('select 1', done); } });
            await p.query('select 1');
            await p.query('select 1');
            await p.end();
            return calls;
        });
        await step('pool verify fails', async () => {
            const p = new D.Pool({ connectionString: url, max: 1, verify: (_v: Any, done: Any) => { done(new Error('not good')); } });
            const r = await p.query('select 1').then(() => 'fine', showError);
            const n = p.totalCount;
            await p.end();
            return r + ' ' + n;
        });
        await step('pool.query(function)', async () => { const p = new D.Pool({ connectionString: url }); const r = await new Promise((resolve) => { p.query((e: Any) => resolve(showError(e))); }); await p.end(); return r; });
        await step('release after end', async () => {
            const p = new D.Pool({ connectionString: url, max: 1 });
            const x = await p.connect();
            const gone = x.end();
            x.release();
            await gone;
            const r = await p.query('select 1 as a');
            await p.end();
            return showResult(r) + ' ' + p.totalCount;
        });
    }
    if (group === 'lost') {
        await step('pool: idle connection terminated', async () => {
            const p = new D.Pool({ connectionString: url, max: 1 });
            const other = open();
            const errors: string[] = [];
            p.on('error', (e: Any, client: Any) => errors.push(e.code + ' ' + (client instanceof D.Client)));
            const pid = (await p.query('select pg_backend_pid() as p')).rows[0].p;
            await other.query('select pg_terminate_backend($1)', [pid]);
            await sleep(150);
            const counts = [p.totalCount, p.idleCount].join();
            const next = [show((await p.query('select 7 as a')).rows), show((await p.query('select 8 as a')).rows)].join();
            await p.end();
            await other.end();
            return [errors.join(), counts, next].join(' / ');
        });
        await step('pool: connection terminated in use', async () => {
            const p = open({ max: 1 });
            const other = open();
            const c = await p.connect();
            const errors: string[] = [];
            c.on('error', (e: Any) => errors.push(e.message));
            const pid = c.processID;
            const waiting = p.query('select 5 as a');
            await c.query('BEGIN');
            const running = c.query('select pg_sleep(5)').then(showResult, showError);
            await sleep(150);
            await other.query('select pg_terminate_backend($1)', [pid]);
            const r = await running;
            await sleep(150);
            const rollback = await c.query('ROLLBACK').then(showResult, showError);
            c.release();
            const next = show((await waiting).rows);
            await p.end();
            await other.end();
            return [r, errors.join(), rollback, next].join(' / ');
        });
    }

    if (group === 'restart') {
        const p = open({ max: 3 });
        const errors: string[] = [];
        p.on('error', (e: Any) => errors.push(e.code));
        await Promise.all([1, 2, 3].map(() => p.query('select pg_sleep(0.05)')));
        restartServer();
        let answer = 'none';
        for (let i = 0; i < 40 && answer !== '9'; i++) {
            try { answer = String((await p.query('select 9 as a')).rows[0].a); } catch (e) { answer = (e as Error).message; await sleep(250); }
        }
        line('idle clients reported', errors.join());
        line('answer after the restart', answer);
        await step('six at once', async () => (await Promise.all([1, 2, 3, 4, 5, 6].map((n) => p.query('select $1::int as a', [n])))).map((r: Any) => r.rows[0].a).join());
        await step('counts', async () => [p.totalCount, p.waitingCount].join());
        await p.end();
    }
    if (group === 'cursor' || group === 'copy') await compareStreams(D, group, step, open);
    line('finished', group);
}
