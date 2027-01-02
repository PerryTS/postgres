// @perryts/postgres/pg-copy-streams — the API of the `pg-copy-streams`
// package: COPY ... FROM STDIN as a writable stream, COPY ... TO STDOUT as a
// readable one.

import { Readable, Writable, type ReadableOptions, type WritableOptions } from 'node:stream';
import { writeCopyFail } from '../protocol/writer';
import type { TxnStatus } from '../protocol/decoder';
import type { Link, Operation, OperationSource, QueryCallback } from './query';
import { tidyOnClose } from './tidy';
import type { CustomTypesConfig } from './types';
import { putCopyHeader, writeQuery } from './wire';

type Done = (err?: Error | null) => void;

/** `COPY 5` → 5 */
function copiedRows(tag: string): number {
    return tag.indexOf('COPY ') === 0 ? parseInt(tag.substring(5), 10) : 0;
}

/** Write rows into a table: `client.query(from('COPY t FROM STDIN'))`.
 *  'finish' comes when the server has stored them. */
export class CopyFromStream extends Writable implements OperationSource {
    readonly text: string;
    /** Rows the server stored; known at 'finish'. */
    rowCount: number = 0;
    private readonly operation: CopyFrom;

    constructor(text: string, options?: WritableOptions) {
        super(options);
        this.text = text;
        this.operation = new CopyFrom(this);
        tidyOnClose(this);
    }

    /** @internal */
    _operation(link: Link, _types: CustomTypesConfig): Operation {
        return this.operation.attach(link);
    }

    override _write(chunk: Buffer, _encoding: string, callback: Done): void {
        this.operation.write([chunk], callback);
    }

    override _writev(chunks: { chunk: Buffer }[], callback: Done): void {
        const data: Buffer[] = [];
        for (let i = 0; i < chunks.length; i++) {
            data.push(chunks[i].chunk);
        }
        this.operation.write(data, callback);
    }

    override _final(callback: Done): void {
        this.operation.finish(callback);
    }

    override _destroy(err: Error | null, callback: Done): void {
        this.operation.abort(err, callback);
    }
}

const COPY_DONE = Buffer.from([0x63, 0, 0, 0, 4]);

class CopyFrom implements Operation {
    readonly name: undefined = undefined;
    readonly queryTimeout: number = 0;
    readonly extended: boolean = false;
    callback: QueryCallback = () => {};
    private readonly stream: CopyFromStream;
    private link: Link | null = null;
    /** The server takes data. */
    private open: boolean = false;
    /** What to do as soon as it does. */
    private waiting: (() => void) | null = null;
    private onFinished: Done | null = null;
    private onAborted: { err: Error | null; callback: Done } | null = null;
    /** Finished or failed; what the application still writes is dropped. */
    private over: boolean = false;
    /** The server ended the COPY itself. */
    private rejected: boolean = false;

    constructor(stream: CopyFromStream) {
        this.stream = stream;
    }

    attach(link: Link): Operation {
        if (this.link !== null) {
            throw new Error('A COPY stream can only be used once');
        }
        this.link = link;
        return this;
    }

    private whenOpen(action: () => void): void {
        if (this.open) {
            action();
        } else {
            this.waiting = action;
        }
    }

    write(chunks: Buffer[], callback: Done): void {
        this.whenOpen(() => {
            if (this.over) {
                callback(); // the server's error follows
                return;
            }
            let length = 0;
            for (let i = 0; i < chunks.length; i++) {
                length += chunks[i].length;
            }
            const out = Buffer.allocUnsafe(5 + length);
            let at = putCopyHeader(out, 0, length);
            for (let i = 0; i < chunks.length; i++) {
                chunks[i].copy(out, at);
                at += chunks[i].length;
            }
            const link = this.link as Link;
            if (link.send(out)) {
                callback();
            } else {
                link.drained(callback);
            }
        });
    }

    finish(callback: Done): void {
        this.onFinished = callback;
        this.whenOpen(() => {
            if (!this.over) {
                (this.link as Link).send(COPY_DONE);
            }
        });
    }

    abort(err: Error | null, callback: Done): void {
        if (this.over || this.link === null || this.onAborted !== null) {
            this.over = this.over || this.link === null;
            callback(err);
            return;
        }
        this.onAborted = { err: err, callback: callback };
        this.whenOpen(() => {
            if (!this.over) {
                const reason = err !== null ? err.message : 'the stream was destroyed';
                (this.link as Link).send(writeCopyFail(reason));
            }
        });
    }

    prepare(_known: string | undefined): Buffer {
        return this.over ? writeQuery('') : writeQuery(this.stream.text);
    }

    copyIn(): void {
        this.open = true;
        if (this.over) {
            (this.link as Link).send(writeCopyFail('the query timed out'));
        }
        this.proceed();
    }

    private proceed(): void {
        const action = this.waiting;
        this.waiting = null;
        if (action !== null) {
            action();
        }
    }

    parsed(): void {}
    fields(_payload: Buffer): void {}
    row(_buf: Buffer, _bytes: Uint8Array, _start: number, _end: number): void {}

    complete(tag: string): void {
        this.stream.rowCount = copiedRows(tag);
    }

    error(err: Error): void {
        this.rejected = true;
        (this.link as Link).queryRejected(this);
        this.fail(err);
    }

    ready(status: TxnStatus): void {
        this.rejected = true;
        (this.link as Link).queryDone(status);
        if (this.over) {
            return;
        }
        if (!this.open) {
            this.fail(new Error('Not a COPY ... FROM STDIN statement'));
            return;
        }
        this.over = true;
        const finished = this.onFinished;
        if (finished !== null) {
            finished();
        }
        if (this.onAborted !== null) {
            this.onAborted.callback(this.onAborted.err); // too late to stop it
        }
        const callback = this.callback;
        callback(null, this.stream);
    }

    fail(err: unknown): void {
        if (this.over) {
            return;
        }
        this.over = true;
        if (this.open && !this.rejected) {
            // After a timeout; does nothing on a lost connection.
            (this.link as Link).send(writeCopyFail('the query timed out'));
        }
        const aborted = this.onAborted;
        if (aborted !== null) {
            // As pg-copy-streams does: what the server said about it.
            aborted.callback(err as Error);
        } else {
            this.stream.destroy(err as Error);
            this.proceed(); // let go of a write that waits
        }
        const callback = this.callback;
        callback(err, undefined);
    }
}

/** Read what a COPY writes: `client.query(to('COPY t TO STDOUT'))`. */
class CopyToStream extends Readable implements OperationSource {
    readonly text: string;
    /** Rows the server sent; known at 'end'. */
    rowCount: number = 0;
    private readonly operation: CopyTo;

    constructor(text: string, options?: ReadableOptions) {
        super(options);
        this.text = text;
        this.operation = new CopyTo(this);
        tidyOnClose(this);
    }

    /** @internal */
    _operation(link: Link, _types: CustomTypesConfig): Operation {
        return this.operation.attach(link);
    }

    override _read(_size: number): void {
        this.operation.resume();
    }

    override _destroy(err: Error | null, callback: Done): void {
        this.operation.discard();
        callback(err);
    }
}

class CopyTo implements Operation {
    readonly name: undefined = undefined;
    readonly queryTimeout: number = 0;
    readonly extended: boolean = false;
    callback: QueryCallback = () => {};
    private readonly stream: CopyToStream;
    private link: Link | null = null;
    private running: boolean = false;
    private paused: boolean = false;
    private discarding: boolean = false;
    private copied: boolean = false;
    private failed: boolean = false;
    // The data of the messages that arrived together, moved next to each
    // other inside their own buffer: one piece per packet, not one per row.
    private buf: Buffer | null = null;
    private from: number = 0;
    private to: number = 0;

    constructor(stream: CopyToStream) {
        this.stream = stream;
    }

    attach(link: Link): Operation {
        if (this.link !== null) {
            throw new Error('A COPY stream can only be used once');
        }
        this.link = link;
        return this;
    }

    resume(): void {
        if (this.paused && this.running) {
            this.paused = false;
            (this.link as Link).pauseReading(false);
        }
    }

    /** The reader has gone: skip what the server still sends. */
    discard(): void {
        this.discarding = true;
        this.buf = null;
        this.resume();
    }

    prepare(_known: string | undefined): Buffer {
        if (this.discarding) {
            return writeQuery('');
        }
        this.running = true;
        return writeQuery(this.stream.text);
    }

    copyData(buf: Buffer, start: number, end: number): void {
        this.copied = true;
        if (this.discarding) {
            return;
        }
        if (this.buf === null) {
            this.buf = buf;
            this.from = start;
            this.to = end;
        } else {
            buf.copy(buf, this.to, start, end);
            this.to += end - start;
        }
    }

    chunkEnd(): void {
        const buf = this.buf;
        this.buf = null;
        if (buf !== null && !this.stream.push(buf.subarray(this.from, this.to)) && this.running && !this.discarding) {
            this.paused = true;
            (this.link as Link).pauseReading(true);
        }
    }

    parsed(): void {}
    fields(_payload: Buffer): void {}
    row(_buf: Buffer, _bytes: Uint8Array, _start: number, _end: number): void {}

    complete(tag: string): void {
        this.copied = this.copied || tag.indexOf('COPY ') === 0;
        this.stream.rowCount = copiedRows(tag);
    }

    error(err: Error): void {
        (this.link as Link).queryRejected(this);
        this.fail(err);
    }

    ready(status: TxnStatus): void {
        this.chunkEnd();
        this.running = false;
        if (this.paused) {
            this.paused = false;
            (this.link as Link).pauseReading(false);
        }
        (this.link as Link).queryDone(status);
        if (this.failed) {
            return;
        }
        if (!this.copied && !this.discarding) {
            this.fail(new Error('Not a COPY ... TO STDOUT statement'));
            return;
        }
        if (!this.discarding) {
            this.stream.push(null);
        }
        const callback = this.callback;
        callback(null, this.stream);
    }

    fail(err: unknown): void {
        if (this.failed) {
            return;
        }
        this.failed = true;
        this.chunkEnd();
        this.stream.destroy(err as Error);
        const callback = this.callback;
        callback(err, undefined);
    }
}

export type { CopyToStream };

export function from(text: string, options?: WritableOptions): CopyFromStream {
    return new CopyFromStream(text, options);
}

export function to(text: string, options?: ReadableOptions): CopyToStream {
    return new CopyToStream(text, options);
}
