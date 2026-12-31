// JavaScript value → text-format parameter, for parameters without a
// declared type. The server infers the type from the query, so the text
// has to be what that type's input function accepts: an array literal for
// arrays, JSON for objects, a timestamp with its offset for a Date.

/** A parameter ready for Bind: text (format 0) or raw bytes (format 1). */
export interface EncodedParam {
    bytes: Buffer | null;
    /** True when `bytes` are the value itself, not its text form. */
    binary: boolean;
}

const NULL_PARAM: EncodedParam = { bytes: null, binary: false };

function pad(n: number, width: number): string {
    const s = String(n);
    return s.length >= width ? s : '0'.repeat(width - s.length) + s;
}

/** Local wall-clock time with its UTC offset: right for timestamptz, and
 *  `date` / `timestamp` columns get the local day and time. */
export function dateToText(d: Date): string {
    let year = d.getFullYear();
    const bc = year < 1;
    if (bc) {
        year = Math.abs(year) + 1; // there is no year 0 in SQL
    }
    let offset = -d.getTimezoneOffset();
    const sign = offset < 0 ? '-' : '+';
    offset = Math.abs(offset);
    return pad(year, 4) + '-' + pad(d.getMonth() + 1, 2) + '-' + pad(d.getDate(), 2)
        + 'T' + pad(d.getHours(), 2) + ':' + pad(d.getMinutes(), 2) + ':' + pad(d.getSeconds(), 2)
        + '.' + pad(d.getMilliseconds(), 3)
        + sign + pad(Math.floor(offset / 60), 2) + ':' + pad(offset % 60, 2)
        + (bc ? ' BC' : '');
}

/** Any typed array or DataView as a Buffer over the same bytes. */
function viewToBuffer(v: ArrayBufferView): Buffer {
    if (Buffer.isBuffer(v)) {
        return v;
    }
    return Buffer.from(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength);
}

function quoteElement(s: string): string {
    if (s.indexOf('"') < 0 && s.indexOf('\\') < 0) {
        return '"' + s + '"';
    }
    return '"' + s.split('\\').join('\\\\').split('"').join('\\"') + '"';
}

/** Array literal; nested arrays become further dimensions. */
export function arrayToText(values: unknown[], objectToText: (v: object) => unknown): string {
    const parts: string[] = [];
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (v === null || v === undefined) {
            parts.push('NULL');
        } else if (Array.isArray(v)) {
            parts.push(arrayToText(v, objectToText));
        } else if (typeof v === 'object' && ArrayBuffer.isView(v)) {
            parts.push('\\\\x' + viewToBuffer(v).toString('hex'));
        } else {
            const text = valueToText(v, objectToText, []);
            parts.push(text === null ? 'NULL' : quoteElement(typeof text === 'string' ? text : text.toString('utf8')));
        }
    }
    return '{' + parts.join(',') + '}';
}

/** `seen`: the objects already converted on the way to `v`. */
function valueToText(v: unknown, objectToText: (v: object) => unknown, seen: object[]): string | Buffer | null {
    if (v === null || v === undefined) {
        return null;
    }
    if (typeof v !== 'object') {
        return String(v);
    }
    if (ArrayBuffer.isView(v)) {
        return viewToBuffer(v);
    }
    if (v instanceof Date) {
        return dateToText(v);
    }
    if (Array.isArray(v)) {
        return arrayToText(v, objectToText);
    }
    if (seen.indexOf(v) >= 0) {
        throw new Error('circular reference detected while preparing "' + String(v) + '" for query');
    }
    const converted = objectToText(v);
    if (converted === null || converted === undefined || typeof converted === 'string') {
        return converted === undefined ? null : converted as string | null;
    }
    // objectToText handed back another value to encode.
    seen.push(v);
    return valueToText(converted, objectToText, seen);
}

/** One parameter as text, bytes or NULL. */
export function prepareWith(v: unknown, objectToText: (v: object) => unknown): string | Buffer | null {
    return valueToText(v, objectToText, []);
}

/**
 * Encode one parameter. `objectToText` decides what happens to objects
 * that are not a Date, an array or bytes.
 */
export function encodeParam(v: unknown, objectToText: (v: object) => unknown): EncodedParam {
    const text = valueToText(v, objectToText, []);
    if (text === null) {
        return NULL_PARAM;
    }
    if (typeof text === 'string') {
        return { bytes: Buffer.from(text, 'utf8'), binary: false };
    }
    return { bytes: text, binary: true };
}

/**
 * This driver's own rule: an object that knows how to print itself
 * (Decimal, PgDate, PgTimestamp, a caller's class) is sent as that text,
 * so values read from one query can be passed to the next. Anything else
 * is JSON.
 */
export function objectToText(v: object): unknown {
    if ((v as { toString: unknown }).toString !== Object.prototype.toString
        && typeof (v as { toString: unknown }).toString === 'function') {
        return v.toString();
    }
    return JSON.stringify(v);
}
