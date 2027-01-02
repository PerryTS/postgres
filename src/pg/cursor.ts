// @perryts/postgres/pg-cursor — the API of the `pg-cursor` package: read the
// rows of a query some at a time, so that a large result never has to fit in
// memory. The behaviour follows pg-cursor
// (https://github.com/brianc/node-postgres, MIT).

import { EventEmitter } from 'node:events';
import { writeSync } from '../protocol/writer';
import type { TxnStatus } from '../protocol/decoder';
import type { Link, Operation, OperationSource, QueryCallback } from './query';
import { Result, RowReader } from './result';
import type { CustomTypesConfig } from './types';
import { prepareValue } from './utils';
import { writeCloseSync, writeExecuteFlush, writeParseBindDescribe } from './wire';

export interface CursorConfig {
    /** Rows as arrays instead of objects. */
    rowMode?: 'array';
    types?: CustomTypesConfig;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any;
export type ReadCallback = (err: Error | null | undefined, rows: Row[], result: Result) => void;

interface PendingRead {
    count: number;
    callback: ReadCallback;
}

let nextPortal = 1;

export class Cursor extends EventEmitter implements Operation, OperationSource {
    readonly text: string;
    readonly name: undefined = undefined;
    readonly queryTimeout: number = 0;
    readonly extended: boolean = true;
    callback: QueryCallback = () => {};
    state: 'initialized' | 'submitted' | 'idle' | 'busy' | 'done' | 'error' = 'initialized';

    private readonly config: CursorConfig;
    private readonly params: (string | Buffer | null)[] = [];
    private readonly result: Result;
    private readonly portal: string;
    private link: Link | null = null;
    private types: CustomTypesConfig | undefined = undefined;
    private reader: RowReader | null = null;
    private rows: Row[] = [];
    private rowEvents: boolean = false;
    private reads: PendingRead[] = [];
    private current: PendingRead | null = null;
    private failure: unknown = null;
    /** Close and Sync are sent, or need not be. */
    private closing: boolean = false;
    /** The connection is free again, or lost. */
    private released: boolean = false;
    private closeCallbacks: (() => void)[] = [];

    constructor(text: string, values?: unknown[] | null, config?: CursorConfig) {
        super();
        this.text = text;
        this.config = config !== undefined && config !== null ? config : {};
        this.result = new Result(this.config.rowMode);
        this.portal = 'C_' + nextPortal;
        nextPortal += 1;
        if (values) {
            for (let i = 0; i < values.length; i++) {
                this.params.push(prepareValue(values[i]));
            }
        }
    }

    // ─── For the application ─────────────────────────────────────────────

    /** The next `count` rows; fewer, or none, at the end of the result. */
    read(count: number): Promise<Row[]>;
    read(count: number, callback: ReadCallback): void;
    read(count: number, callback?: ReadCallback): Promise<Row[]> | void {
        if (callback === undefined) {
            return new Promise<Row[]>((resolve, reject) => {
                this.startRead(count, (err, rows) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(rows);
                    }
                });
            });
        }
        this.startRead(count, callback);
    }

    /** Give up the rows not read yet. The connection is free afterwards. */
    close(): Promise<void>;
    close(callback: (err?: Error) => void): void;
    close(callback?: (err?: Error) => void): Promise<void> | void {
        if (callback === undefined) {
            return new Promise<void>((resolve) => { this.startClose(resolve); });
        }
        this.startClose(callback);
    }

    private startRead(count: number, callback: ReadCallback): void {
        if (this.state === 'error') {
            setImmediate(() => { callback(this.failure as Error, undefined as unknown as Row[], this.result); });
        } else if (this.state === 'done') {
            setImmediate(() => { callback(null, [], this.result); });
        } else {
            this.reads.push({ count: count, callback: callback });
            this.sendRead();
        }
    }

    private startClose(callback: () => void): void {
        if (this.state === 'initialized') {
            // Not sent yet: `prepare` lets its turn pass.
            this.closing = true;
            this.state = 'done';
            const waiting = this.reads;
            this.reads = [];
            setImmediate(() => {
                for (let i = 0; i < waiting.length; i++) {
                    waiting[i].callback(null, [], this.result);
                }
                callback();
            });
            return;
        }
        if (this.released) {
            setImmediate(callback);
            return;
        }
        this.closeCallbacks.push(callback);
        this.closePortal();
    }

    private sendRead(): void {
        if (this.current !== null || this.closing || this.reads.length === 0 || this.link === null
            || this.state === 'initialized') {
            return;
        }
        this.current = this.reads.shift() as PendingRead;
        this.state = 'busy';
        this.link.send(writeExecuteFlush(this.portal, this.current.count));
    }

    private closePortal(): void {
        if (!this.closing) {
            this.closing = true;
            if (this.state !== 'error') {
                this.state = 'done';
            }
            (this.link as Link).send(writeCloseSync(this.portal));
        }
    }

    /** Hand the collected rows to the read they are for. */
    private answer(): void {
        const read = this.current;
        const rows = this.rows;
        this.current = null;
        this.rows = [];
        setImmediate(() => {
            if (read !== null) {
                this.result.rows = rows;
                read.callback(null, rows, this.result);
            }
        });
    }

    // ─── For the client ──────────────────────────────────────────────────

    /** @internal */
    _operation(link: Link, types: CustomTypesConfig): Operation {
        if (this.link !== null) {
            throw new Error('A cursor can only be used once');
        }
        this.types = this.config.types !== undefined ? this.config.types : types;
        this.link = link;
        return this;
    }

    /** @internal */
    prepare(_known: string | undefined): Buffer {
        if (this.closing) {
            return writeSync();
        }
        if (typeof this.text !== 'string') {
            throw new Error('A query must have either text or a name. Supplying neither is unsupported.');
        }
        this.state = 'submitted';
        // The first read, if there is one already, goes along.
        const first = this.reads.shift();
        const more = first !== undefined ? writeExecuteFlush(this.portal, first.count) : null;
        const spare = more !== null ? more.length : 5;
        const out = writeParseBindDescribe('', this.text, this.portal, this.params, spare);
        if (more !== null) {
            this.current = first as PendingRead;
            this.state = 'busy';
            more.copy(out, out.length - spare);
        } else {
            out[out.length - 5] = 0x48; // 'H' Flush
            out.writeInt32BE(4, out.length - 4);
        }
        return out;
    }

    /** @internal */
    parsed(): void {
        // Of no interest: the statement is unnamed.
    }

    /** @internal */
    fields(payload: Buffer): void {
        this.reader = new RowReader(payload, this.types, this.config.rowMode === 'array');
        this.result.fields = this.reader.fields;
        this.described();
    }

    /** @internal */
    noData(): void {
        this.described();
    }

    private described(): void {
        if (this.state === 'submitted') {
            this.state = 'idle';
        }
        this.sendRead();
    }

    /** @internal */
    row(buf: Buffer, bytes: Uint8Array, start: number, end: number): void {
        if (this.reader === null || this.failure !== null || this.closing) {
            return;
        }
        let row: Row;
        try {
            row = this.reader.read(buf, bytes, start, end);
        } catch (e) {
            this.reportFailure(e); // a type parser threw
            this.closePortal();
            return;
        }
        if (this.rows.push(row) === 1) {
            this.rowEvents = this.listenerCount('row') > 0;
        }
        if (this.rowEvents) {
            this.emit('row', row, this.result);
        }
    }

    /** @internal */
    suspended(): void {
        if (!this.closing) {
            this.state = 'idle';
            this.answer();
            this.sendRead();
        }
    }

    /** @internal */
    complete(tag: string): void {
        this.result.addCommandComplete(tag);
        this.closePortal();
    }

    /** @internal */
    emptyQuery(): void {
        this.closePortal();
    }

    /** @internal */
    error(err: Error): void {
        // The server skips everything up to a Sync.
        if (!this.closing) {
            this.closing = true;
            (this.link as Link).send(writeSync());
        }
        this.reportFailure(err);
    }

    /** @internal */
    ready(status: TxnStatus): void {
        this.released = true;
        this.reader = null;
        (this.link as Link).queryDone(status);
        if (this.failure === null) {
            this.state = 'done';
            this.answer();
            const rest = this.reads;
            this.reads = [];
            setImmediate(() => {
                for (let i = 0; i < rest.length; i++) {
                    rest[i].callback(null, [], this.result);
                }
            });
            this.emit('end', this.result);
            const callback = this.callback;
            callback(null, this.result);
        }
        this.finishClose();
    }

    /** The connection is lost, or the query timed out. @internal */
    fail(err: unknown): void {
        if (this.released) {
            return;
        }
        this.released = true;
        if (this.state !== 'initialized') {
            this.closePortal(); // after a timeout; does nothing on a lost connection
        }
        this.closing = true;
        this.reportFailure(err);
        this.finishClose();
    }

    private finishClose(): void {
        const callbacks = this.closeCallbacks;
        this.closeCallbacks = [];
        for (let i = 0; i < callbacks.length; i++) {
            callbacks[i]();
        }
    }

    private reportFailure(err: unknown): void {
        if (this.failure !== null) {
            return;
        }
        this.failure = err;
        this.state = 'error';
        const waiting = this.reads;
        if (this.current !== null) {
            waiting.unshift(this.current);
        }
        this.current = null;
        this.reads = [];
        this.rows = [];
        for (let i = 0; i < waiting.length; i++) {
            waiting[i].callback(err as Error, undefined as unknown as Row[], this.result);
        }
        if (this.listenerCount('error') > 0) {
            this.emit('error', err);
        }
        const callback = this.callback;
        callback(err, undefined);
    }
}

export default Cursor;
