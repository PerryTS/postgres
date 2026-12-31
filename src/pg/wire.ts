// The messages of the pg entry. A query with parameters sends Parse + Bind +
// Describe + Execute + Sync; writing them into one buffer in one pass is
// worth it. Cursors send the same messages in several steps.

import { writeQuery } from '../protocol/writer';

export { writeQuery };

function putInt32(bytes: Uint8Array, at: number, v: number): number {
    bytes[at] = (v >>> 24) & 255;
    bytes[at + 1] = (v >>> 16) & 255;
    bytes[at + 2] = (v >>> 8) & 255;
    bytes[at + 3] = v & 255;
    return at + 4;
}

function putInt16(bytes: Uint8Array, at: number, v: number): number {
    bytes[at] = (v >>> 8) & 255;
    bytes[at + 1] = v & 255;
    return at + 2;
}

/**
 * `text` null: the statement `name` was parsed earlier on this connection.
 * Parameters are text, except that bytes are sent as they are.
 */
export function writeExtendedQuery(name: string, text: string | null, params: (string | Buffer | null)[]): Buffer {
    const out = writeParseBindDescribe(name, text, '', params, 15);
    const bytes: Uint8Array = new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, out.length);
    putSync(bytes, putExecute(bytes, out.length - 15, '', 0));
    return out;
}

/** Execute up to `rows` rows of the portal, then Flush. */
export function writeExecuteFlush(portal: string, rows: number): Buffer {
    const out = Buffer.allocUnsafe(1 + 8 + portal.length + 1 + 5);
    const bytes: Uint8Array = new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, out.length);
    const at = putExecute(bytes, 0, portal, rows);
    bytes[at] = 0x48; // 'H' Flush
    putInt32(bytes, at + 1, 4);
    return out;
}

/** Close the portal, then Sync. */
export function writeCloseSync(portal: string): Buffer {
    const out = Buffer.allocUnsafe(1 + 4 + 1 + portal.length + 1 + 5);
    const bytes: Uint8Array = new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, out.length);
    bytes[0] = 0x43; // 'C' Close
    let at = putInt32(bytes, 1, 4 + 1 + portal.length + 1);
    bytes[at] = 0x50; // 'P' a portal
    at = putAscii(bytes, at + 1, portal);
    putSync(bytes, at);
    return out;
}

/** The start of a CopyData message; `length` bytes of data follow it. */
export function putCopyHeader(out: Buffer, at: number, length: number): number {
    const bytes: Uint8Array = new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, out.length);
    bytes[at] = 0x64; // 'd' CopyData
    return putInt32(bytes, at + 1, 4 + length);
}

/** Portal names are ours, so they are ASCII. */
function putAscii(bytes: Uint8Array, at: number, text: string): number {
    for (let i = 0; i < text.length; i++) {
        bytes[at + i] = text.charCodeAt(i);
    }
    bytes[at + text.length] = 0;
    return at + text.length + 1;
}

function putExecute(bytes: Uint8Array, at: number, portal: string, rows: number): number {
    bytes[at] = 0x45; // 'E' Execute
    const end = putAscii(bytes, putInt32(bytes, at + 1, 4 + portal.length + 1 + 4), portal);
    return putInt32(bytes, end, rows); // 0 = all
}

function putSync(bytes: Uint8Array, at: number): number {
    bytes[at] = 0x53; // 'S' Sync
    return putInt32(bytes, at + 1, 4);
}

/** Parse + Bind + Describe for a portal, with `spare` free bytes at the end. */
export function writeParseBindDescribe(
    name: string,
    text: string | null,
    portal: string,
    params: (string | Buffer | null)[],
    spare: number
): Buffer {
    const nameLength = Buffer.byteLength(name, 'utf8');
    const textLength = text !== null ? Buffer.byteLength(text, 'utf8') : 0;
    const count = params.length;
    if (count > 65535) {
        throw new Error('a query can have at most 65535 parameters, got ' + count);
    }
    const lengths: number[] = [];
    let valuesLength = 0;
    let anyBytes = false;
    for (let i = 0; i < count; i++) {
        const p = params[i];
        let n = -1;
        if (typeof p === 'string') {
            n = Buffer.byteLength(p, 'utf8');
        } else if (p !== null) {
            n = p.length;
            anyBytes = true;
        }
        lengths.push(n);
        valuesLength += 4 + (n > 0 ? n : 0);
    }
    const parseSize = text !== null ? 4 + nameLength + 1 + textLength + 1 + 2 : 0;
    const bindSize = 4 + portal.length + 1 + nameLength + 1 + 2 + (anyBytes ? count * 2 : 0) + 2 + valuesLength + 2;
    const total = (text !== null ? 1 + parseSize : 0) + 1 + bindSize + 7 + portal.length + spare;

    const out = Buffer.allocUnsafe(total);
    const bytes: Uint8Array = new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, total);
    let at = 0;
    if (text !== null) {
        bytes[at] = 0x50; // 'P' Parse
        at = putInt32(bytes, at + 1, parseSize);
        out.write(name, at, 'utf8');
        at += nameLength;
        bytes[at] = 0;
        at += 1;
        out.write(text, at, 'utf8');
        at += textLength;
        bytes[at] = 0;
        at = putInt16(bytes, at + 1, 0); // no declared types: the server infers them
    }
    bytes[at] = 0x42; // 'B' Bind
    at = putInt32(bytes, at + 1, bindSize);
    at = putAscii(bytes, at, portal);
    out.write(name, at, 'utf8');
    at += nameLength;
    bytes[at] = 0;
    at += 1;
    if (anyBytes) {
        at = putInt16(bytes, at, count);
        for (let i = 0; i < count; i++) {
            const p = params[i];
            at = putInt16(bytes, at, p !== null && typeof p !== 'string' ? 1 : 0);
        }
    } else {
        at = putInt16(bytes, at, 0); // all text
    }
    at = putInt16(bytes, at, count);
    for (let i = 0; i < count; i++) {
        const p = params[i];
        at = putInt32(bytes, at, lengths[i]);
        if (typeof p === 'string') {
            out.write(p, at, 'utf8');
            at += lengths[i];
        } else if (p !== null) {
            p.copy(out, at);
            at += lengths[i];
        }
    }
    at = putInt16(bytes, at, 0); // results in text
    bytes[at] = 0x44; // 'D' Describe
    at = putInt32(bytes, at + 1, 4 + 1 + portal.length + 1);
    bytes[at] = 0x50; // 'P' a portal
    putAscii(bytes, at + 1, portal);
    return out;
}
