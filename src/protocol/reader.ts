// Inbound message accumulator. Owns a small byte buffer, receives chunks
// from the underlying socket's `'data'` event, and yields complete typed
// message frames as soon as they're available.
//
// Any trailing incomplete bytes are retained for the next `feed` call.

import { parseFrame, FrameView } from './framing';

export class MessageReader {
    private buf: Buffer = Buffer.alloc(0);
    /** Chunks of a message that is not complete yet, joined once it is. */
    private parts: Buffer[] = [];
    private partsLength: number = 0;
    /** Bytes the first message in `parts` needs in total; 0 = not known. */
    private needed: number = 0;

    /**
     * Take in `chunk` and call `each(buf, bytes, type, start, end)` for
     * every complete message, where `buf[start..end)` is its payload.
     * `bytes` is the same memory as a plain Uint8Array: compiled by Perry,
     * indexing that is far cheaper than the read methods of a Buffer.
     * Nothing is copied or allocated per message, which matters for results
     * with many rows. The bytes stay valid after the call; `each` returns
     * false to stop and drop the rest.
     */
    read(
        chunk: Buffer,
        each: (buf: Buffer, bytes: Uint8Array, type: number, start: number, end: number) => boolean
    ): void {
        let buf = chunk;
        if (this.partsLength > 0) {
            this.parts.push(chunk);
            this.partsLength += chunk.length;
            if (this.partsLength < this.needed) {
                return;
            }
            // Joining on every chunk would copy a large value over and over.
            buf = Buffer.concat(this.parts, this.partsLength);
            this.parts = [];
            this.partsLength = 0;
        }
        const size = buf.length;
        const bytes: Uint8Array = new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, size);
        let pos = 0;
        this.needed = 5;
        while (size - pos >= 5) {
            const length = (bytes[pos + 1] << 24) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 8) | bytes[pos + 4];
            if (length < 4) {
                throw new Error('MessageReader: invalid length ' + length + ' (must be >= 4)');
            }
            const end = pos + 1 + length;
            if (end > size) {
                this.needed = 1 + length;
                break;
            }
            const start = pos + 5;
            const type = bytes[pos];
            pos = end;
            if (!each(buf, bytes, type, start, end)) {
                return;
            }
        }
        if (pos < size) {
            // A copy, so that the consumed part can be collected.
            this.parts = [pos === 0 ? buf : Buffer.from(buf.subarray(pos))];
            this.partsLength = size - pos;
        }
    }

    /**
     * Append `chunk` to the internal buffer and return every complete
     * frame that can now be parsed.
     *
     * Returned `payload` values are SUBARRAY views into the underlying
     * chunk — they share its memory until JS GC collects both. Safe to
     * retain across subsequent `feed` calls because reassigning
     * `this.buf` doesn't invalidate previous slices: each held slice
     * keeps the original ArrayBuffer alive on its own. Skipping the
     * old per-frame `Buffer.from(...)` copy is significant on bulk
     * results — for a 10k-row response that's 10k+ saved memmoves.
     */
    feed(chunk: Buffer): FrameView[] {
        if (this.buf.length === 0) {
            // Fast path: no pending bytes, process `chunk` in place.
            this.buf = chunk;
        } else {
            this.buf = Buffer.concat([this.buf, chunk]);
        }

        const out: FrameView[] = [];
        let offset = 0;
        while (offset < this.buf.length) {
            const frame = parseFrame(this.buf, offset);
            if (frame === null) {
                break;
            }
            out.push(frame);
            offset += frame.consumed;
        }

        if (offset > 0) {
            // Keep the leftover partial frame as its own copy so the
            // (potentially much larger) consumed prefix can be GC'd.
            this.buf = offset < this.buf.length
                ? Buffer.from(this.buf.subarray(offset))
                : Buffer.alloc(0);
        }
        return out;
    }

    /** True iff the internal buffer still contains a partial message. */
    hasPending(): boolean {
        return this.buf.length > 0;
    }

    /** Discard any buffered bytes. Useful on reconnect. */
    reset(): void {
        this.buf = Buffer.alloc(0);
    }
}
