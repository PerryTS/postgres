// Text → JavaScript, with node-postgres' choices (the `pg-types` package):
// bigint and numeric stay text, dates become Date in local time, intervals
// become PostgresInterval. `types.setTypeParser` changes them globally.

import { parseInterval as intervalParts } from '../types/datetime';

export type TypeFormat = 'text' | 'binary';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TypeParser = (value: any) => any;

/** Anything that hands out parsers: `types`, a client, a query's `types`. */
export interface CustomTypesConfig {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getTypeParser(oid: number, format?: any): any;
}

// ─── Scalars ─────────────────────────────────────────────────────────────────

/** Types nobody registered a parser for. */
export function parseText(value: string): string {
    return String(value);
}

/** int8 does not fit a JavaScript number, so it stays text. */
export function parseBigInteger(value: string): string {
    return value;
}

export function parseInteger(value: string): number {
    return parseInt(value, 10);
}

export function parseFloatText(value: string): number {
    return parseFloat(value);
}

export function parseBool(value: string): boolean {
    return value === 't' || value === 'true' || value === 'TRUE' || value === 'y'
        || value === 'yes' || value === 'on' || value === '1';
}

function parseJson(value: string): unknown {
    return JSON.parse(value);
}

function isOctal(c: number): boolean {
    return c >= 48 && c <= 55;
}

function parseBytea(value: string): Buffer {
    if (value.charAt(0) === '\\' && value.charAt(1) === 'x') {
        return Buffer.from(value.substring(2), 'hex');
    }
    // bytea_output = 'escape'
    const out: number[] = [];
    let i = 0;
    while (i < value.length) {
        const c = value.charCodeAt(i);
        if (c !== 92) {
            out.push(c);
            i += 1;
        } else if (isOctal(value.charCodeAt(i + 1)) && isOctal(value.charCodeAt(i + 2)) && isOctal(value.charCodeAt(i + 3))) {
            out.push(parseInt(value.substring(i + 1, i + 4), 8));
            i += 4;
        } else {
            out.push(92);
            i += 2;
        }
    }
    return Buffer.from(out);
}

function parsePoint(value: string): { x: number; y: number } | null {
    if (value.charAt(0) !== '(') {
        return null;
    }
    const bits = value.substring(1, value.length - 1).split(',');
    return { x: parseFloat(bits[0]), y: parseFloat(bits[1]) };
}

function parseCircle(value: string): { x: number; y: number; radius: number } | null {
    const close = value.indexOf(')');
    if (value.charAt(0) !== '<' || close < 0) {
        return null;
    }
    const bits = value.substring(2, close).split(',');
    return {
        x: parseFloat(bits[0]),
        y: parseFloat(bits[1]),
        radius: parseFloat(value.substring(close + 2, value.length - 1)),
    };
}

// ─── Dates ───────────────────────────────────────────────────────────────────

/** `count` digits from `at`, or -1 when one of them is something else. */
function digits(s: string, at: number, count: number): number {
    if (at + count > s.length) {
        return -1;
    }
    let n = 0;
    for (let i = at; i < at + count; i++) {
        const c = s.charCodeAt(i) - 48;
        if (c < 0 || c > 9) {
            return -1;
        }
        n = n * 10 + c;
    }
    return n;
}

/**
 * date, timestamp and timestamptz in the ISO DateStyle. Without an offset
 * the text is local time; `infinity` is the number; other styles give null.
 */
export function parseDate(value: string): Date | number | null {
    if (value === 'infinity') {
        return Infinity;
    }
    if (value === '-infinity') {
        return -Infinity;
    }
    let text = value;
    let bc = false;
    if (text.length > 3 && text.substring(text.length - 3) === ' BC') {
        bc = true;
        text = text.substring(0, text.length - 3);
    }
    const dash = text.indexOf('-');
    let year = dash > 0 ? digits(text, 0, dash) : -1;
    const month = digits(text, dash + 1, 2);
    const day = digits(text, dash + 4, 2);
    if (year < 0 || month < 0 || day < 0 || text.charAt(dash + 3) !== '-') {
        return null;
    }
    if (bc) {
        year = 1 - year; // 1 BC is year 0
    }
    const t = dash + 6;
    if (t === text.length) {
        return localDate(year, month, day, 0, 0, 0, 0);
    }
    const hour = digits(text, t + 1, 2);
    const minute = digits(text, t + 4, 2);
    const second = digits(text, t + 7, 2);
    if (text.charAt(t) !== ' ' || hour < 0 || minute < 0 || second < 0) {
        return null;
    }
    let at = t + 9;
    let ms = 0;
    if (text.charAt(at) === '.') {
        at += 1;
        let scale = 100;
        while (at < text.length) {
            const c = text.charCodeAt(at) - 48;
            if (c < 0 || c > 9) {
                break;
            }
            ms += c * scale;
            scale = scale === 100 ? 10 : scale === 10 ? 1 : 0;
            at += 1;
        }
    }
    if (at >= text.length) {
        return localDate(year, month, day, hour, minute, second, ms);
    }
    const sign = text.charAt(at) === '-' ? -1 : 1;
    let offset = digits(text, at + 1, 2) * 3600;
    if (text.charAt(at + 3) === ':') {
        offset += digits(text, at + 4, 2) * 60;
        if (text.charAt(at + 6) === ':') {
            offset += digits(text, at + 7, 2);
        }
    }
    return new Date(utcMs(year, month, day) + (hour * 3600 + minute * 60 + second - sign * offset) * 1000 + ms);
}

function localDate(year: number, month: number, day: number, h: number, m: number, s: number, ms: number): Date {
    const d = new Date(year, month - 1, day, h, m, s, ms);
    if (year >= 0 && year < 100) {
        d.setFullYear(year); // the constructor reads 0-99 as 1900-1999
    }
    return d;
}

/** Midnight UTC, in milliseconds. Date.UTC would read years 0-99 as 1900-1999. */
export function utcMs(year: number, month: number, day: number): number {
    const y = month <= 2 ? year - 1 : year;
    const era = Math.floor(y / 400);
    const yearOfEra = y - era * 400;
    const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
    const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
    return (era * 146097 + dayOfEra - 719468) * 86400000;
}

// ─── Interval ────────────────────────────────────────────────────────────────

/** An interval by unit. Units that are zero are absent. */
// The units are declared apart from the class: as class fields they would
// exist on every interval, as undefined.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface PostgresInterval {
    years?: number;
    months?: number;
    days?: number;
    hours?: number;
    minutes?: number;
    seconds?: number;
    milliseconds?: number;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class PostgresInterval {
    constructor(raw?: string) {
        if (raw === undefined || raw === '') {
            return;
        }
        const p = intervalParts(raw);
        const years = Math.trunc(p.months / 12);
        const hours = Math.trunc(p.seconds / 3600);
        const minutes = Math.trunc((p.seconds - hours * 3600) / 60);
        const months = p.months - years * 12;
        const seconds = p.seconds - hours * 3600 - minutes * 60;
        if (years !== 0) this.years = years;
        if (months !== 0) this.months = months;
        if (p.days !== 0) this.days = p.days;
        if (hours !== 0) this.hours = hours;
        if (minutes !== 0) this.minutes = minutes;
        if (seconds !== 0) this.seconds = seconds;
        if (p.micros !== 0) this.milliseconds = p.micros / 1000;
    }

    /** Text Postgres reads back; also what a parameter is sent as. */
    toPostgres(): string {
        const parts: string[] = [];
        if (this.seconds !== undefined || this.milliseconds) {
            parts.push(this.secondsText() + ' seconds');
        }
        if (this.minutes !== undefined) parts.push(this.minutes + ' minutes');
        if (this.hours !== undefined) parts.push(this.hours + ' hours');
        if (this.days !== undefined) parts.push(this.days + ' days');
        if (this.months !== undefined) parts.push(this.months + ' months');
        if (this.years !== undefined) parts.push(this.years + ' years');
        return parts.length === 0 ? '0' : parts.join(' ');
    }

    /** ISO 8601 duration with every unit: `P0Y0M1DT2H0M0S`. */
    toISOString(): string {
        return 'P' + (this.years || 0) + 'Y' + (this.months || 0) + 'M' + (this.days || 0) + 'DT'
            + (this.hours || 0) + 'H' + (this.minutes || 0) + 'M' + this.secondsText() + 'S';
    }

    toISO(): string {
        return this.toISOString();
    }

    private secondsText(): string {
        const seconds = this.seconds || 0;
        if (!this.milliseconds) {
            return String(seconds);
        }
        let text = (seconds + this.milliseconds / 1000).toFixed(6);
        while (text.charAt(text.length - 1) === '0') {
            text = text.substring(0, text.length - 1);
        }
        return text.charAt(text.length - 1) === '.' ? text.substring(0, text.length - 1) : text;
    }
}

function parseInterval(value: string): PostgresInterval {
    return new PostgresInterval(value);
}

// ─── Arrays ──────────────────────────────────────────────────────────────────

/** Reads one array literal; nested braces become nested arrays. */
class ArrayReader {
    private readonly s: string;
    private readonly element: TypeParser;
    private at: number;

    constructor(s: string, element: TypeParser) {
        this.s = s;
        this.element = element;
        // `[2:3]={...}`: bounds that do not start at 1.
        this.at = s.charAt(0) === '[' ? s.indexOf('=') + 1 : 0;
    }

    read(): unknown[] {
        const s = this.s;
        const out: unknown[] = [];
        this.at += 1; // {
        while (this.at < s.length) {
            const c = s.charAt(this.at);
            if (c === '}') {
                this.at += 1;
                return out;
            }
            if (c === ',') {
                this.at += 1;
            } else if (c === '{') {
                out.push(this.read());
            } else if (c === '"') {
                out.push(this.element(this.quoted()));
            } else {
                let end = this.at;
                while (end < s.length && s.charAt(end) !== ',' && s.charAt(end) !== '}') {
                    end += 1;
                }
                const word = s.substring(this.at, end);
                this.at = end;
                out.push(word === 'NULL' ? null : this.element(word));
            }
        }
        throw new Error('array dimension not balanced');
    }

    private quoted(): string {
        const s = this.s;
        let out = '';
        let start = this.at + 1;
        let i = start;
        while (i < s.length) {
            const c = s.charAt(i);
            if (c === '\\') {
                out += s.substring(start, i);
                start = i + 1;
                i += 2;
            } else if (c === '"') {
                break;
            } else {
                i += 1;
            }
        }
        this.at = i + 1;
        return out + s.substring(start, i);
    }
}

function arrayOf(element: TypeParser): TypeParser {
    return (value: string): unknown[] => new ArrayReader(value, element).read();
}

/** pg-types' `arrayParser`. */
export const arrayParser = {
    create(source: string, transform?: TypeParser): { parse(): unknown[] } {
        return { parse: () => new ArrayReader(source, transform !== undefined ? transform : parseText).read() };
    },
};

// ─── Registry ────────────────────────────────────────────────────────────────

const textParsers = new Map<number, TypeParser>();
const binaryParsers = new Map<number, TypeParser>();
let registered = false;

function register(oids: number[], parser: TypeParser): void {
    for (let i = 0; i < oids.length; i++) {
        textParsers.set(oids[i], parser);
    }
}

function registerBuiltins(): void {
    if (registered) {
        return;
    }
    registered = true;
    register([20], parseBigInteger);
    register([21, 23, 26], parseInteger); // int2, int4, oid
    register([700, 701], parseFloatText);
    register([16], parseBool);
    register([1082, 1114, 1184], parseDate); // date, timestamp, timestamptz
    register([600], parsePoint);
    register([718], parseCircle);
    register([1186], parseInterval);
    register([17], parseBytea);
    register([114, 3802], parseJson);
    register([1000], arrayOf(parseBool));
    register([1001], arrayOf(parseBytea));
    register([1005, 1007, 1028], arrayOf(parseInteger)); // int2[], int4[], oid[]
    register([1016], arrayOf(parseBigInteger));
    register([1017], arrayOf(parsePoint));
    register([1021, 1022, 1231], arrayOf(parseFloatText)); // float4[], float8[], numeric[]
    register([1115, 1182, 1185], arrayOf(parseDate));
    register([1187], arrayOf(parseInterval));
    register([199, 3807], arrayOf(parseJson));
    // cidr[], bpchar[], varchar[], text[], macaddr[], inet[], numrange[],
    // uuid[], money[], time[], timetz[]. Others, name[] among them, stay text.
    register([651, 1014, 1015, 1008, 1009, 1040, 1041, 3907, 2951, 791, 1183, 1270], arrayOf(parseText));
}

/** The parser in use for a type. */
export function getTypeParser(oid: number, format?: TypeFormat): TypeParser {
    registerBuiltins();
    const parser = (format === 'binary' ? binaryParsers : textParsers).get(oid);
    return parser !== undefined ? parser : parseText;
}

/** Use `parser` for a type from now on, on every client. */
export function setTypeParser(oid: number, format: TypeFormat | TypeParser, parser?: TypeParser): void {
    registerBuiltins();
    if (typeof format === 'function') {
        textParsers.set(oid, format);
    } else {
        (format === 'binary' ? binaryParsers : textParsers).set(oid, parser as TypeParser);
    }
}

/** Type names and OIDs, as in pg-types. */
export const builtins = {
    BOOL: 16, BYTEA: 17, CHAR: 18, INT8: 20, INT2: 21, INT4: 23, REGPROC: 24, TEXT: 25, OID: 26, TID: 27,
    XID: 28, CID: 29, JSON: 114, XML: 142, PG_NODE_TREE: 194, SMGR: 210, PATH: 602, POLYGON: 604, CIDR: 650,
    FLOAT4: 700, FLOAT8: 701, ABSTIME: 702, RELTIME: 703, TINTERVAL: 704, CIRCLE: 718, MACADDR8: 774,
    MONEY: 790, MACADDR: 829, INET: 869, ACLITEM: 1033, BPCHAR: 1042, VARCHAR: 1043, DATE: 1082, TIME: 1083,
    TIMESTAMP: 1114, TIMESTAMPTZ: 1184, INTERVAL: 1186, TIMETZ: 1266, BIT: 1560, VARBIT: 1562, NUMERIC: 1700,
    REFCURSOR: 1790, REGPROCEDURE: 2202, REGOPER: 2203, REGOPERATOR: 2204, REGCLASS: 2205, REGTYPE: 2206,
    UUID: 2950, TXID_SNAPSHOT: 2970, PG_LSN: 3220, PG_NDISTINCT: 3361, PG_DEPENDENCIES: 3402, TSVECTOR: 3614,
    TSQUERY: 3615, GTSVECTOR: 3642, REGCONFIG: 3734, REGDICTIONARY: 3769, JSONB: 3802, REGNAMESPACE: 4089,
    REGROLE: 4096,
};

/** Parsers for one client; anything not set falls through to `base`. */
export class TypeOverrides implements CustomTypesConfig {
    private readonly base: CustomTypesConfig | undefined;
    private readonly text = new Map<number, TypeParser>();
    private readonly binary = new Map<number, TypeParser>();

    constructor(base?: CustomTypesConfig) {
        this.base = base;
    }

    setTypeParser(oid: number, format: TypeFormat | TypeParser, parser?: TypeParser): void {
        if (typeof format === 'function') {
            this.text.set(oid, format);
        } else {
            (format === 'binary' ? this.binary : this.text).set(oid, parser as TypeParser);
        }
    }

    getTypeParser(oid: number, format?: TypeFormat): TypeParser {
        const own = (format === 'binary' ? this.binary : this.text).get(oid);
        if (own !== undefined) {
            return own;
        }
        if (this.base !== undefined) {
            return this.base.getTypeParser(oid, format !== undefined ? format : 'text') as TypeParser;
        }
        return getTypeParser(oid, format);
    }
}
