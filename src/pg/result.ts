// Query results in node-postgres' shape, built straight from the bytes of
// each DataRow. Reading many rows is where a driver spends its time, so the
// common types are read without a string or a function call in between, and
// nothing but the row itself is allocated.

import { decodeRowDescription, type FieldDescription } from '../protocol/decoder';
import { isPerry } from '../transport/net-socket';
import {
    getTypeParser,
    parseBigInteger,
    parseBool,
    parseDate,
    parseFloatText,
    parseInteger,
    parseText,
    utcMs,
    type CustomTypesConfig,
    type TypeParser,
} from './types';

export interface FieldDef {
    name: string;
    tableID: number;
    columnID: number;
    dataTypeID: number;
    dataTypeSize: number;
    dataTypeModifier: number;
    format: string;
}

// `json` is merged in so that other results have no such property.
export interface Result {
    /** With `rowMode: 'json'`: the rows as JSON. */
    json?: Buffer;
}

export class Result {
    command: string | null = null;
    rowCount: number | null = null;
    oid: number | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rows: any[] = [];
    fields: FieldDef[] = [];
    rowAsArray: boolean;

    constructor(rowMode?: string) {
        this.rowAsArray = rowMode === 'array';
    }

    /** For 'row' listeners that collect the rows themselves. */
    addRow(row: unknown): void {
        this.rows.push(row);
    }

    /** Command tag: `SELECT 5`, `INSERT 0 1`, `CREATE TABLE`. */
    addCommandComplete(tag: string): void {
        const words = tag.split(' ');
        this.command = words[0];
        const first = words.length > 1 ? wholeNumber(words[1]) : -1;
        if (first < 0) {
            return; // no count: CREATE TABLE, BEGIN
        }
        const second = words.length > 2 ? wholeNumber(words[2]) : -1;
        if (second >= 0) {
            this.oid = first;
            this.rowCount = second;
        } else {
            this.rowCount = first;
        }
    }
}

function wholeNumber(s: string): number {
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 48 || c > 57) {
            return -1;
        }
    }
    return s.length > 0 ? parseInt(s, 10) : -1;
}

// How a column is read. The built-in parsers have a direct path; a parser
// the application set gets the text, as in pg.
const READ_PARSER = 0;
export const READ_TEXT = 1;
export const READ_INTEGER = 2;
export const READ_BOOL = 3;
export const READ_DATE = 4;
const READ_FLOAT = 5;

function readerFor(parser: TypeParser): number {
    if (parser === parseText || parser === parseBigInteger) return READ_TEXT;
    if (parser === parseInteger) return READ_INTEGER;
    if (parser === parseBool) return READ_BOOL;
    if (parser === parseDate) return READ_DATE;
    if (parser === parseFloatText) return READ_FLOAT;
    return READ_PARSER;
}

const NO_BYTES: Uint8Array = new Uint8Array(0);

type Row = Record<string, unknown>;
type RowMaker = (values: unknown[]) => Row;

const ROW_MAKERS = new Map<string, RowMaker | null>();

/**
 * On Node.js and Bun, a function that returns an object literal with these
 * columns: V8 and JavaScriptCore build that several times faster than an
 * object filled by name. Null where code generation is off, and in programs
 * compiled by Perry, which would interpret it.
 */
function rowMaker(names: string[]): RowMaker | null {
    if (isPerry()) {
        return null;
    }
    const key = names.join('\0'); // a name cannot hold a zero byte
    const known = ROW_MAKERS.get(key);
    if (known !== undefined) {
        return known;
    }
    const parts: string[] = [];
    for (let i = 0; i < names.length; i++) {
        // Brackets make `__proto__` an ordinary column.
        parts.push('[' + JSON.stringify(names[i]) + ']: v[' + i + ']');
    }
    let maker: RowMaker | null = null;
    try {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        maker = new Function('v', 'return {' + parts.join(', ') + '};') as RowMaker;
    } catch (_e) {
        maker = null;
    }
    if (ROW_MAKERS.size >= 1000) {
        ROW_MAKERS.clear(); // queries with generated column names
    }
    ROW_MAKERS.set(key, maker);
    return maker;
}

interface Columns {
    readonly described: FieldDescription[];
    readonly names: string[];
    /** A column called `__proto__` cannot simply be assigned. */
    readonly plainNames: boolean;
    /** Not made before rows are asked for as objects. */
    maker: RowMaker | null | undefined;
}

const COLUMNS = new Map<string, Columns>();

/** A program sends the same queries again and again: the description of their
 *  columns is taken apart once. Parsers are not kept; they may change. */
function columnsOf(payload: Buffer): Columns {
    const key = payload.length <= 2000 ? payload.toString('latin1') : '';
    if (key !== '') {
        const known = COLUMNS.get(key);
        if (known !== undefined) {
            return known;
        }
    }
    const described = decodeRowDescription(payload);
    const names: string[] = [];
    for (let i = 0; i < described.length; i++) {
        names.push(described[i].name);
    }
    const columns: Columns = {
        described: described, names: names, plainNames: names.indexOf('__proto__') < 0, maker: undefined,
    };
    if (key !== '') {
        if (COLUMNS.size >= 500) {
            COLUMNS.clear(); // queries with generated column names
        }
        COLUMNS.set(key, columns);
    }
    return columns;
}

/** Turns the DataRow messages of one result into rows. */
export class RowReader {
    readonly fields: FieldDef[] = [];
    protected readonly names: string[];
    protected readonly kinds: number[] = [];
    private readonly parsers: TypeParser[] = [];
    private readonly asArray: boolean;
    private readonly maker: RowMaker | null;
    private readonly plainNames: boolean;
    private readonly values: unknown[] = [];
    // The previous text of each column and where it came from: many columns
    // repeat a few values, and comparing bytes is cheaper than a new string.
    private readonly lastText: string[] = [];
    private readonly lastBytes: Uint8Array[] = [];
    private readonly lastStart: number[] = [];
    private readonly lastLength: number[] = [];
    // Compiled by Perry, a call into Buffer costs as much as reading 60 bytes,
    // whatever its length. There each row is decoded once, and short ASCII
    // texts are slices of it.
    private readonly slices: boolean = isPerry();
    private rowText: string = '';
    private rowStart: number = 0;
    // The previous day, for dates that repeat it.
    private localDay: number = -1;
    private localDayMs: number = 0;
    private utcDay: number = -1;
    private utcDayMs: number = 0;

    constructor(payload: Buffer, types: CustomTypesConfig | undefined, asArray: boolean) {
        const columns = columnsOf(payload);
        const described = columns.described;
        this.names = columns.names;
        for (let i = 0; i < described.length; i++) {
            const d = described[i];
            const oid = d.typeOid >>> 0;
            this.fields.push({
                name: d.name,
                tableID: d.tableOid >>> 0,
                columnID: d.columnAttrNum,
                dataTypeID: oid,
                dataTypeSize: d.typeSize,
                dataTypeModifier: d.typeModifier,
                format: 'text',
            });
            const parser = types !== undefined
                ? types.getTypeParser(oid, 'text') as TypeParser
                : getTypeParser(oid, 'text');
            this.parsers.push(parser);
            this.kinds.push(readerFor(parser));
            this.values.push(null);
            this.lastText.push('');
            this.lastBytes.push(NO_BYTES);
            this.lastStart.push(0);
            this.lastLength.push(-1);
        }
        this.asArray = asArray;
        if (!asArray && columns.maker === undefined) {
            columns.maker = rowMaker(columns.names);
        }
        this.maker = asArray || columns.maker === undefined ? null : columns.maker;
        this.plainNames = columns.plainNames;
    }

    read(buf: Buffer, bytes: Uint8Array, start: number, end: number): Row | unknown[] {
        if (this.slices) {
            this.rowText = end - start <= 1000 ? buf.toString('latin1', start, end) : '';
            this.rowStart = start;
        }
        const count = this.kinds.length;
        let at = start + 2; // column count
        if (this.maker !== null) {
            const values = this.values;
            for (let i = 0; i < count; i++) {
                const length = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
                at += 4;
                if (length < 0) {
                    values[i] = null;
                } else {
                    values[i] = this.cell(i, buf, bytes, at, at + length);
                    at += length;
                }
            }
            return this.maker(values);
        }
        if (this.asArray) {
            const row: unknown[] = [];
            for (let i = 0; i < count; i++) {
                const length = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
                at += 4;
                if (length < 0) {
                    row.push(null);
                } else {
                    row.push(this.cell(i, buf, bytes, at, at + length));
                    at += length;
                }
            }
            return row;
        }
        const names = this.names;
        const row: Row = {};
        for (let i = 0; i < count; i++) {
            const length = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
            at += 4;
            let value: unknown = null;
            if (length >= 0) {
                value = this.cell(i, buf, bytes, at, at + length);
                at += length;
            }
            if (this.plainNames) {
                row[names[i]] = value;
            } else {
                setOwn(row, names[i], value);
            }
        }
        return row;
    }

    protected cell(i: number, buf: Buffer, bytes: Uint8Array, a: number, b: number): unknown {
        switch (this.kinds[i]) {
            case READ_TEXT:
                return this.text(i, buf, bytes, a, b);
            case READ_INTEGER:
                return readInteger(bytes, a, b);
            case READ_BOOL:
                return bytes[a] === 116; // 't'
            case READ_DATE:
                return this.date(buf, bytes, a, b);
            case READ_FLOAT:
                return parseFloat(buf.toString('utf8', a, b));
            default: {
                const parser = this.parsers[i];
                return parser(buf.toString('utf8', a, b));
            }
        }
    }

    private text(i: number, buf: Buffer, bytes: Uint8Array, a: number, b: number): string {
        const length = b - a;
        if (this.slices) {
            if (length > 64 || this.rowText === '' || !isAscii(bytes, a, b)) {
                return buf.toString('utf8', a, b);
            }
            return this.rowText.slice(a - this.rowStart, b - this.rowStart);
        }
        if (length === this.lastLength[i]) {
            // Backwards: numbers and names with a serial differ at the end.
            const last: Uint8Array = this.lastBytes[i];
            const shift = this.lastStart[i] - a;
            let k = b - 1;
            while (k >= a && bytes[k] === last[k + shift]) {
                k -= 1;
            }
            if (k < a) {
                return this.lastText[i];
            }
        }
        const text = buf.toString('utf8', a, b);
        this.lastText[i] = text;
        this.lastBytes[i] = bytes;
        this.lastStart[i] = a;
        this.lastLength[i] = length;
        return text;
    }

    /** `YYYY-MM-DD`, then optionally ` HH:MM:SS[.ffffff]`, then optionally an
     *  offset. Anything else goes through the general parser. */
    protected date(buf: Buffer, bytes: Uint8Array, a: number, b: number): Date | number | null {
        const ms = this.moment(bytes, a, b);
        return ms === ms ? new Date(ms) : parseDate(buf.toString('utf8', a, b));
    }

    /** Milliseconds since 1970, or NaN where the general parser is needed. */
    protected moment(bytes: Uint8Array, a: number, b: number): number {
        const length = b - a;
        const year = length >= 10 ? number4(bytes, a) : 0;
        if (year < 100 || bytes[a + 4] !== 45 || bytes[a + 7] !== 45 || bytes[b - 1] === 67 /* BC */) {
            return NaN;
        }
        const month = number2(bytes, a + 5);
        const day = number2(bytes, a + 8);
        const key = (year * 100 + month) * 100 + day;
        if (length === 10) {
            if (key !== this.localDay) {
                this.localDayMs = new Date(year, month - 1, day).getTime();
                this.localDay = key;
            }
            return this.localDayMs;
        }
        if (length < 19 || bytes[a + 10] !== 32) {
            return NaN;
        }
        const hour = number2(bytes, a + 11);
        const minute = number2(bytes, a + 14);
        const second = number2(bytes, a + 17);
        let at = a + 19;
        let ms = 0;
        if (at < b && bytes[at] === 46) {
            at += 1;
            let scale = 100;
            while (at < b && bytes[at] >= 48 && bytes[at] <= 57) {
                if (scale >= 1) {
                    ms += (bytes[at] - 48) * scale;
                    scale = scale === 100 ? 10 : scale === 10 ? 1 : 0;
                }
                at += 1;
            }
        }
        if (at >= b) {
            return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
        }
        let offset = number2(bytes, at + 1) * 3600;
        if (at + 6 <= b) {
            offset += number2(bytes, at + 4) * 60;
            if (at + 9 <= b) {
                offset += number2(bytes, at + 7);
            }
        }
        if (bytes[at] === 45) {
            offset = -offset;
        }
        if (key !== this.utcDay) {
            this.utcDayMs = utcMs(year, month, day);
            this.utcDay = key;
        }
        return this.utcDayMs + (hour * 3600 + minute * 60 + second - offset) * 1000 + ms;
    }
}

/** Set a property even when it is called `__proto__`. */
function setOwn(o: Row, name: string, value: unknown): void {
    if (name === '__proto__') {
        Object.defineProperty(o, name, { value: value, writable: true, enumerable: true, configurable: true });
    } else {
        o[name] = value;
    }
}

function isAscii(bytes: Uint8Array, a: number, b: number): boolean {
    for (let k = a; k < b; k++) {
        if (bytes[k] > 127) {
            return false;
        }
    }
    return true;
}

function readInteger(bytes: Uint8Array, a: number, b: number): number {
    let i = a;
    const negative = bytes[a] === 45;
    if (negative) {
        i += 1;
    }
    let n = 0;
    while (i < b) {
        n = n * 10 + (bytes[i] - 48);
        i += 1;
    }
    return negative ? -n : n;
}

function number2(bytes: Uint8Array, at: number): number {
    return (bytes[at] - 48) * 10 + (bytes[at + 1] - 48);
}

function number4(bytes: Uint8Array, at: number): number {
    return number2(bytes, at) * 100 + number2(bytes, at + 2);
}
