// `rowMode: 'json'`: DataRow messages written as JSON directly, without rows,
// strings or numbers in between. The bytes are those of JSON.stringify(result.rows).

import { isPerry } from '../transport/net-socket';
import { READ_BOOL, READ_DATE, READ_INTEGER, READ_TEXT, RowReader } from './result';
import type { CustomTypesConfig } from './types';

const HEX = '0123456789abcdef';

// `00` to `99`
const TWO: string[] = [];
for (let i = 0; i < 100; i++) {
    TWO.push((i < 10 ? '0' : '') + i);
}

export class JsonReader extends RowReader {
    private out: Uint8Array = new Uint8Array(65536);
    private used: number = 1;
    /** `{"id":`, `,"name":`, ... encoded once per result. */
    private readonly keys: Uint8Array[] = [];
    /** JSON.stringify leaves one of two columns with the same name, and puts
     *  names that are whole numbers first. */
    private readonly simple: boolean;
    // The previous day of each column, as a number and as `"2026-01-31T`.
    private readonly day: number[] = [];
    private readonly dayText: Uint8Array[] = [];

    // Compiled by Perry, storing a byte costs more than appending a whole cell
    // to a string, and a call into Buffer as much as reading 60 bytes. There
    // each row is decoded once and the output is put together from slices.
    // Not a whole chunk: lengths and NULLs are not ASCII, and a slice of such
    // a string takes time in proportion to its position.
    private readonly strings: boolean = isPerry();
    private readonly heads: string[] = [];
    private readonly dayString: string[] = [];
    private pending: string[] = ['['];
    private pendingLength: number = 0;
    private readonly done: Buffer[] = [];
    private rows: number = 0;

    constructor(payload: Buffer, types: CustomTypesConfig | undefined) {
        super(payload, types, false);
        this.out[0] = 91; // [
        const seen = new Set<string>();
        let simple = true;
        const none: Uint8Array = new Uint8Array(0);
        for (let i = 0; i < this.names.length; i++) {
            const name = this.names[i];
            const first = name.length > 0 ? name.charCodeAt(0) : 0;
            if (seen.has(name) || (first >= 48 && first <= 57)) {
                simple = false;
            }
            seen.add(name);
            this.heads.push((i === 0 ? '{' : ',') + JSON.stringify(name) + ':');
            this.dayString.push('');
            this.keys.push(plain(Buffer.from((i === 0 ? '{' : ',') + JSON.stringify(name) + ':')));
            this.day.push(NaN);
            this.dayText.push(none);
        }
        this.simple = simple && this.names.length > 0;
    }

    add(buf: Buffer, bytes: Uint8Array, start: number, end: number): void {
        if (this.strings) {
            this.addString(buf, bytes, start, end);
            return;
        }
        // At worst every byte becomes \u00xx.
        this.reserve((end - start) * 6 + 2);
        if (this.used > 1) {
            this.out[this.used++] = 44;
        }
        if (!this.simple) {
            this.append(plain(Buffer.from(JSON.stringify(this.read(buf, bytes, start, end)))));
            return;
        }
        const count = this.kinds.length;
        const from = this.used;
        let at = start + 2;
        for (let i = 0; i < count; i++) {
            const length = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
            at += 4;
            this.append(this.keys[i]);
            if (length < 0) {
                this.word(110, 117, 108, 108);
                continue;
            }
            const stop = at + length;
            this.reserve(length * 6 + 16);
            switch (this.kinds[i]) {
                case READ_TEXT:
                    this.quoted(bytes, at, stop);
                    break;
                case READ_INTEGER: {
                    const out: Uint8Array = this.out;
                    let to = this.used;
                    for (let k = at; k < stop; k++) out[to++] = bytes[k];
                    this.used = to;
                    break;
                }
                case READ_BOOL:
                    if (bytes[at] === 116) {
                        this.word(116, 114, 117, 101);
                    } else {
                        this.word(102, 97, 108, 115);
                        this.out[this.used++] = 101;
                    }
                    break;
                case READ_DATE:
                    this.when(i, buf, bytes, at, stop);
                    break;
                default: {
                    // What a parser of the application or a rarer type returned.
                    const json = JSON.stringify(this.cell(i, buf, bytes, at, stop));
                    if (json === undefined) {
                        // JSON.stringify leaves such a column out.
                        this.used = from;
                        this.append(plain(Buffer.from(JSON.stringify(this.read(buf, bytes, start, end)))));
                        return;
                    }
                    this.append(plain(Buffer.from(json)));
                }
            }
            at = stop;
        }
        this.reserve(2);
        this.out[this.used++] = 125;
    }

    private addString(buf: Buffer, bytes: Uint8Array, start: number, end: number): void {
        let text = this.rows > 0 ? ',' : '';
        this.rows += 1;
        if (!this.simple) {
            this.push(text + JSON.stringify(this.read(buf, bytes, start, end)));
            return;
        }
        const row = end - start <= 1000 ? buf.toString('latin1', start, end) : '';
        const count = this.kinds.length;
        let at = start + 2;
        for (let i = 0; i < count; i++) {
            const length = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
            at += 4;
            text += this.heads[i];
            if (length < 0) {
                text += 'null';
                continue;
            }
            const stop = at + length;
            switch (this.kinds[i]) {
                case READ_TEXT:
                    if (length <= 64 && row !== '' && isPlain(bytes, at, stop)) {
                        text += '"' + row.slice(at - start, stop - start) + '"';
                    } else {
                        text += JSON.stringify(buf.toString('utf8', at, stop));
                    }
                    break;
                case READ_INTEGER:
                    text += row !== '' ? row.slice(at - start, stop - start) : buf.toString('latin1', at, stop);
                    break;
                case READ_BOOL:
                    text += bytes[at] === 116 ? 'true' : 'false';
                    break;
                case READ_DATE:
                    text += this.whenString(i, buf, bytes, at, stop);
                    break;
                default: {
                    const json = JSON.stringify(this.cell(i, buf, bytes, at, stop));
                    if (json === undefined) {
                        this.push((this.rows > 1 ? ',' : '') + JSON.stringify(this.read(buf, bytes, start, end)));
                        return;
                    }
                    text += json;
                }
            }
            at = stop;
        }
        this.push(text + '}');
    }

    /** Finished text goes into buffers: one string of everything would have to
     *  be held twice at the end. */
    private push(row: string): void {
        // Joined at the end: appending to a long string in a field copies it.
        this.pending.push(row);
        this.pendingLength += row.length;
        if (this.pendingLength >= 65536) {
            this.done.push(Buffer.from(this.pending.join('')));
            this.pending = [];
            this.pendingLength = 0;
        }
    }

    private whenString(i: number, buf: Buffer, bytes: Uint8Array, a: number, b: number): string {
        const ms = this.moment(bytes, a, b);
        if (!(ms > -62135596800000 && ms < 253402300800000)) { // years 1 to 9999
            return JSON.stringify(this.date(buf, bytes, a, b));
        }
        const day = Math.floor(ms / 86400000);
        if (day !== this.day[i]) {
            this.day[i] = day;
            this.dayString[i] = '"' + new Date(ms).toISOString().slice(0, 11);
        }
        const rest = ms - day * 86400000;
        const seconds = Math.floor(rest / 1000);
        const minutes = Math.floor(seconds / 60);
        const thousandths = rest - seconds * 1000;
        return this.dayString[i] + TWO[Math.floor(minutes / 60)] + ':' + TWO[minutes % 60] + ':' + TWO[seconds % 60]
            + '.' + Math.floor(thousandths / 100) + TWO[thousandths % 100] + 'Z"';
    }

    finish(): Buffer {
        if (this.strings) {
            this.pending.push(']');
            this.done.push(Buffer.from(this.pending.join('')));
            return this.done.length === 1 ? this.done[0] : Buffer.concat(this.done);
        }
        this.reserve(1);
        this.out[this.used++] = 93;
        return Buffer.from(this.out.buffer as ArrayBuffer, 0, this.used);
    }

    private word(a: number, b: number, c: number, d: number): void {
        this.reserve(5);
        const out: Uint8Array = this.out;
        const to = this.used;
        out[to] = a;
        out[to + 1] = b;
        out[to + 2] = c;
        out[to + 3] = d;
        this.used = to + 4;
    }

    private quoted(bytes: Uint8Array, a: number, b: number): void {
        const out: Uint8Array = this.out;
        let to = this.used;
        out[to++] = 34;
        for (let k = a; k < b; k++) {
            const c = bytes[k];
            if (c >= 32 && c !== 34 && c !== 92) {
                out[to++] = c;
                continue;
            }
            out[to++] = 92;
            if (c === 34 || c === 92) out[to++] = c;
            else if (c === 10) out[to++] = 110;
            else if (c === 13) out[to++] = 114;
            else if (c === 9) out[to++] = 116;
            else if (c === 8) out[to++] = 98;
            else if (c === 12) out[to++] = 102;
            else {
                out[to++] = 117;
                out[to++] = 48;
                out[to++] = 48;
                out[to++] = HEX.charCodeAt(c >> 4);
                out[to++] = HEX.charCodeAt(c & 15);
            }
        }
        out[to++] = 34;
        this.used = to;
    }

    private when(i: number, buf: Buffer, bytes: Uint8Array, a: number, b: number): void {
        const ms = this.moment(bytes, a, b);
        if (!(ms > -62135596800000 && ms < 253402300800000)) { // years 1 to 9999
            this.append(plain(Buffer.from(JSON.stringify(this.date(buf, bytes, a, b)))));
            return;
        }
        const day = Math.floor(ms / 86400000);
        if (day !== this.day[i]) {
            this.day[i] = day;
            this.dayText[i] = plain(Buffer.from('"' + new Date(ms).toISOString().slice(0, 11)));
        }
        this.append(this.dayText[i]);
        const rest = ms - day * 86400000;
        const seconds = Math.floor(rest / 1000);
        const minutes = Math.floor(seconds / 60);
        const out: Uint8Array = this.out;
        const to = this.used;
        two(out, to, Math.floor(minutes / 60));
        out[to + 2] = 58;
        two(out, to + 3, minutes % 60);
        out[to + 5] = 58;
        two(out, to + 6, seconds % 60);
        out[to + 8] = 46;
        const thousandths = rest - seconds * 1000;
        out[to + 9] = 48 + Math.floor(thousandths / 100);
        two(out, to + 10, thousandths % 100);
        out[to + 12] = 90; // Z
        out[to + 13] = 34;
        this.used = to + 14;
    }

    private append(part: Uint8Array): void {
        this.reserve(part.length + 16);
        const out: Uint8Array = this.out;
        let to = this.used;
        for (let k = 0; k < part.length; k++) out[to++] = part[k];
        this.used = to;
    }

    private reserve(more: number): void {
        const need = this.used + more;
        if (need <= this.out.length) {
            return;
        }
        let size = this.out.length * 2;
        while (size < need) size *= 2;
        const wider: Uint8Array = new Uint8Array(size);
        wider.set(this.out.subarray(0, this.used));
        this.out = wider;
    }
}

/** ASCII without anything that JSON escapes. */
function isPlain(bytes: Uint8Array, a: number, b: number): boolean {
    for (let k = a; k < b; k++) {
        const c = bytes[k];
        if (c < 32 || c > 126 || c === 34 || c === 92) {
            return false;
        }
    }
    return true;
}

function two(out: Uint8Array, at: number, n: number): void {
    const tens = Math.floor(n / 10);
    out[at] = 48 + tens;
    out[at + 1] = 48 + n - tens * 10;
}

function plain(b: Buffer): Uint8Array {
    return new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.length);
}
