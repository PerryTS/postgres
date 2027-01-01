// The parsers, parameter conversion and quoting of `@perryts/postgres/pg`
// against the real pg, without a database.
import { describe, expect, test } from 'bun:test';
import realPg from 'pg';
import pg from '../../src/pg/index';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const samples = [
    '', '0', '-0', '1', '-5', '32767', '2147483647', '9007199254740993', '1234.50', '1e30', 'NaN', 'Infinity', '-Infinity',
    't', 'f', 'true', 'x', '繁體 😀', '\\x00ff5c', 'a\\000b\\\\c',
    '2026-12-31', '0099-01-02', '0044-03-15 BC', '12026-01-02', 'infinity', '-infinity', '1950-06-01',
    '2026-07-01 12:34:56', '2026-07-01 12:34:56.789', '2026-07-01 12:34:56.789999', '2026-07-01 12:34:56.7',
    '2026-07-01 12:34:56+08', '2026-07-01 12:34:56.123456+05:30', '1890-01-01 00:00:00+08:06:01', '2026-07-01 00:00:00-03:30',
    '0050-02-03 04:05:06+00', '0050-02-03 04:05:06', '0010-02-03 04:05:06+00 BC', '31/12/2026', '12-31-2026',
    '(1.5,-2)', '<(1,2),3.5>', '{"a":[1,null,"x"]}', 'null',
    '{}', '{1,2,NULL}', '{{1,2},{3,4}}', '{"a,b","c\\"d","e\\\\f",NULL,"NULL",""}', '[2:3]={5,6}', '{t,f,NULL}',
    '{2026-12-31,infinity}', '{"2026-07-01 12:34:56+08"}', '{"\\\\x00ff"}', '{"(1,2)","(3,4)"}', '{"1 day","02:00:00"}', '{"{\\"a\\":1}","[2]"}',
    '1 day', '1 year 2 mons -3 days 04:05:06.789', '-00:00:00.5', '1 day 02:03:04', '100:00:00',
];

/** Whether the server could send `s` for this type. Elsewhere pg has quirks not
 *  worth copying: it never returns from some text that is not bytea. */
function plausible(oid: number, s: string): boolean {
    const isArray = pg.types.getTypeParser(oid)('{}') instanceof Array;
    if (isArray && !/^(\{|\[2:3\])/.test(s)) return false;
    const element = [1115, 1182, 1185].includes(oid) ? 'date' : oid === 1187 ? 'interval' : oid === 1001 ? 'bytea' : '';
    if (oid === 1186) return s.includes(' ') ? /^-?\d+ (day|year)/.test(s) : /^-?\d+:/.test(s);
    if ([1082, 1114, 1184].includes(oid)) return !s.startsWith('{');
    if (oid === 17) return !s.includes('"');
    if (element === 'interval') return s === '{}' || s.includes('day');
    if (element === 'bytea') return !s.includes('"') || s.includes('x00');
    return true;
}

function outcome(f: () => Any): string {
    const show = (v: Any): string => {
        if (v === null || v === undefined) return String(v);
        if (v instanceof Date) return 'Date ' + v.getTime();
        if (Buffer.isBuffer(v)) return 'bytes ' + v.toString('hex');
        if (Array.isArray(v)) return '[' + v.map(show).join(', ') + ']';
        if (typeof v === 'object') return v.constructor.name + ' {' + Object.keys(v).map((k) => k + ': ' + show(v[k])).join(', ') + '}';
        return typeof v + ' ' + (Object.is(v, -0) ? '-0' : String(v));
    };
    try {
        return show(f());
    } catch (_e) {
        return 'throws';
    }
}

describe('pg entry against pg', () => {
    test('every built-in type reads every sample the same', () => {
        const oids = [...Object.values(realPg.types.builtins as Record<string, number>),
            1000, 1001, 1005, 1007, 1028, 1016, 1017, 1021, 1022, 1231, 1115, 1182, 1185, 1187, 199, 3807,
            651, 1014, 1015, 1008, 1009, 1040, 1041, 3907, 2951, 791, 1183, 1270, 600, 718, 1003, 1002, 999999];
        const different: string[] = [];
        for (const oid of oids) {
            for (const s of samples) {
                if (!plausible(oid, s)) continue;
                const theirs = outcome(() => realPg.types.getTypeParser(oid)(s));
                const ours = outcome(() => pg.types.getTypeParser(oid)(s));
                if (theirs !== ours) different.push(oid + ' ' + s + '\n  pg:   ' + theirs + '\n  ours: ' + ours);
            }
        }
        expect(different).toEqual([]);
    });

    test('type names', () => {
        expect(pg.types.builtins as Any).toEqual(realPg.types.builtins as Any);
    });

    test('intervals print the same', () => {
        for (const s of ['1 day', '1 year 2 mons -3 days 04:05:06.789', '-00:00:00.5', '0', '00:00:01.000001']) {
            const theirs = realPg.types.getTypeParser(1186)(s) as Any;
            const ours = pg.types.getTypeParser(1186)(s) as Any;
            expect(ours.toPostgres()).toBe(theirs.toPostgres());
            expect(ours.toISOString()).toBe(theirs.toISOString());
        }
    });

    test('parameters', () => {
        const shared = { a: 1 };
        const circular: Any = { toPostgres: (): Any => circular };
        const values: Any[] = [
            null, undefined, 1, -0, 1.5, NaN, true, 10n, 'x', '', new Date(0), new Date(2026, 0, 2, 3, 4, 5, 6), new Date(-1e15),
            [], [1, null, 'a"b\\'], [[1], [2]], [shared, shared], ['NULL', ''], [new Date(0)], [Buffer.from([0, 255])], [true, 1.5, 3n],
            shared, { toPostgres: () => 5 }, { toPostgres: (p: Any) => p([1, 2]) }, Buffer.from([1, 2]), new Uint8Array([3, 4]), circular,
        ];
        for (const v of values) {
            expect(outcome(() => pg.utils.prepareValue(v))).toBe(outcome(() => (realPg as Any).utils.prepareValue(v)));
        }
    });

    test('quoting', () => {
        for (const s of ['a', 'a"b', "it's", 'back\\slash', "both\\'", '']) {
            expect(pg.escapeIdentifier(s)).toBe(realPg.escapeIdentifier(s));
            expect(pg.escapeLiteral(s)).toBe(realPg.escapeLiteral(s));
        }
    });

    test('settings that cannot be honoured are refused', () => {
        for (const c of [{ binary: true }, { stream: {} }, { replication: 'database' }, { enableChannelBinding: true }]) {
            expect(() => new pg.Client(c as Any)).toThrow('does not support');
        }
    });

    test('a query object with submit() is taken and returned', () => {
        const client = new pg.Client({ host: 'localhost' });
        const query = { submit: () => {} };
        expect(client.query(query)).toBe(query);
    });

    test('connection settings are read the same', () => {
        const configs: Any[] = [
            undefined, { host: 'h', port: 1, user: 'u', database: 'd' }, 'postgres://u:p%40@h:5/d', 'postgres://u@h/',
            { connectionString: 'postgres://u@h/d', host: 'other', port: 9 }, 'postgres://u@/d?host=/tmp', '/tmp db',
            'postgres://h/d?sslmode=require', 'postgres://h/d?sslmode=no-verify', 'postgres://h/d?sslmode=disable', 'postgres://h/d?ssl=true',
            { host: 'h', ssl: { rejectUnauthorized: false } }, 'postgres://[::1]:7/d', 'postgres://u%20x@h/a%20b',
        ];
        for (const c of configs) {
            const pick = (x: Any): Any => [x.host, x.port, x.user, x.database, x.ssl];
            expect(pick(new pg.Client(c))).toEqual(pick(new realPg.Client(c)));
        }
        // On purpose: pg takes the word "false" for a true value here.
        expect(new pg.Client('postgres://h/d?ssl=false').ssl).toBe(false);
    });
});
