// Parse + Bind + Describe + Execute + Sync in one buffer, written in one
// pass. Every parameter query sends these five, so they are worth it.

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
    const bindSize = 4 + 1 + nameLength + 1 + 2 + (anyBytes ? count * 2 : 0) + 2 + valuesLength + 2;
    const total = (text !== null ? 1 + parseSize : 0) + 1 + bindSize + 7 + 10 + 5;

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
    bytes[at] = 0; // unnamed portal
    at += 1;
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
    bytes[at] = 0x44; // 'D' Describe the unnamed portal
    at = putInt32(bytes, at + 1, 6);
    bytes[at] = 0x50;
    bytes[at + 1] = 0;
    at += 2;
    bytes[at] = 0x45; // 'E' Execute, all rows
    at = putInt32(bytes, at + 1, 9);
    bytes[at] = 0;
    at = putInt32(bytes, at + 1, 0);
    bytes[at] = 0x53; // 'S' Sync
    putInt32(bytes, at + 1, 4);
    return out;
}
