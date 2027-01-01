// One query of a Client: collects its results and reports once.

import type { QuerySink } from '../connection';
import type { TxnStatus } from '../protocol/decoder';
import { JsonReader } from './json';
import { Result, RowReader } from './result';
import type { CustomTypesConfig } from './types';
import { prepareValue } from './utils';
import { writeExtendedQuery, writeQuery } from './wire';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type QueryCallback = (err: any, result: any) => void;

/** A query as text and settings. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface QueryConfig<I = any[]> {
    text: string;
    values?: I;
    /** Names a prepared statement: parsed once per connection. */
    name?: string;
    types?: CustomTypesConfig;
    query_timeout?: number;
    queryMode?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface QueryArrayConfig<I = any[]> extends QueryConfig<I> {
    rowMode: 'array';
}

/** Asks for the bytes of `JSON.stringify(rows)` instead of rows. Not in pg. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface QueryJsonConfig<I = any[]> extends QueryConfig<I> {
    rowMode: 'json';
}

/** What the client needs to hear from its running query. */
export interface QueryOwner {
    statementParsed(name: string, text: string): void;
    queryRejected(query: Operation): void;
    queryDone(txnStatus: TxnStatus): void;
}

/** What a query that takes several round trips needs from its client. */
export interface Link extends QueryOwner {
    /** False when the socket is full; `drained` calls back when it is not. */
    send(bytes: Buffer): boolean;
    drained(callback: () => void): void;
    pauseReading(paused: boolean): void;
}

/** Anything a client runs in its turn: a query, a cursor, a COPY. */
export interface Operation extends QuerySink {
    readonly name: string | undefined;
    readonly queryTimeout: number;
    callback: QueryCallback;
    prepare(known: string | undefined): Buffer;
    fail(err: unknown): void;
    /** Takes the place of `fail` when the time limit passed. */
    timedOut?(err: Error): void;
}

/** An object for `client.query()` that brings its own operation: the cursors
 *  and streams of this package. */
export interface OperationSource {
    _operation(link: Link, types: CustomTypesConfig): Operation;
}

// Not called Query: Perry mixes up classes of one name from two files.
export class QueryOperation implements Operation {
    readonly text: string | undefined;
    readonly name: string | undefined;
    readonly queryTimeout: number;
    callback: QueryCallback;
    extended: boolean = false;
    private readonly values: unknown[] | undefined;
    private readonly types: CustomTypesConfig;
    private readonly rowMode: string | undefined;
    private readonly queryMode: string | undefined;
    private readonly owner: QueryOwner;
    private result: Result;
    private results: Result[] | null = null;
    private reader: RowReader | null = null;
    private json: JsonReader | null = null;
    /** A type parser threw; the rest of the rows is skipped. */
    private failure: { error: unknown } | null = null;
    private reported: boolean = false;
    private onRow: ((row: unknown, result: Result) => void) | null = null;
    private wantsRows: () => boolean = () => true;
    private keepRows: boolean = true;

    constructor(config: Partial<QueryConfig<unknown[]>> & { rowMode?: string }, values: unknown[] | undefined, types: CustomTypesConfig, owner: QueryOwner, callback: QueryCallback) {
        this.text = config.text;
        this.name = config.name;
        this.queryTimeout = config.query_timeout ? Number(config.query_timeout) : 0;
        this.values = values ? values : config.values;
        this.types = config.types !== undefined && config.types !== null ? config.types : types;
        this.rowMode = config.rowMode;
        this.queryMode = config.queryMode;
        this.owner = owner;
        this.callback = callback;
        this.result = this.empty();
    }

    /** Hear of each row; `wantsRows` says whether the result keeps them too. */
    watch(onRow: (row: unknown, result: Result) => void, wantsRows: () => boolean): void {
        this.onRow = onRow;
        this.wantsRows = wantsRows;
    }

    /** The messages to send. `known` is the text this connection already
     *  parsed under `name`. Throws when the query cannot be sent. */
    prepare(known: string | undefined): Buffer {
        const text = this.text;
        const name = this.name;
        if (typeof text !== 'string' && typeof name !== 'string') {
            throw new Error('A query must have either text or a name. Supplying neither is unsupported.');
        }
        if (text && known !== undefined && text !== known) {
            throw new Error("Prepared statements must be unique - '" + name + "' was used for a different statement");
        }
        const values = this.values;
        if (values && !Array.isArray(values)) {
            throw new Error('Query values must be an array');
        }
        const extended = this.queryMode === 'extended' || !!name || (!!text && !!values && values.length > 0);
        this.extended = extended;
        if (!extended) {
            return writeQuery(text as string);
        }
        const params: (string | Buffer | null)[] = [];
        if (values) {
            for (let i = 0; i < values.length; i++) {
                params.push(prepareValue(values[i]));
            }
        }
        return writeExtendedQuery(name ? name : '', known !== undefined ? null : typeof text === 'string' ? text : '', params);
    }

    /** Report an error, once. */
    fail(err: unknown): void {
        if (this.reported) {
            return;
        }
        this.reported = true;
        const callback = this.callback;
        callback(this.failure !== null ? this.failure.error : err, undefined);
    }

    // ─── QuerySink ───────────────────────────────────────────────────────

    parsed(): void {
        if (this.name) {
            this.owner.statementParsed(this.name, typeof this.text === 'string' ? this.text : '');
        }
    }

    private empty(): Result {
        const result = new Result(this.rowMode);
        if (this.rowMode === 'json') {
            result.json = Buffer.from('[]');
        }
        return result;
    }

    /** Several statements in one text give several results. */
    private nextResult(): void {
        if (this.result.command !== null) {
            if (this.results === null) {
                this.results = [this.result];
            }
            this.result = this.empty();
            this.results.push(this.result);
        }
    }

    fields(payload: Buffer): void {
        this.nextResult();
        if (this.rowMode === 'json') {
            this.json = new JsonReader(payload, this.types);
            this.reader = this.json;
        } else {
            this.reader = new RowReader(payload, this.types, this.rowMode === 'array');
        }
        this.result.fields = this.reader.fields;
        this.keepRows = this.onRow === null || this.wantsRows();
    }

    row(buf: Buffer, bytes: Uint8Array, start: number, end: number): void {
        const reader = this.reader;
        if (reader === null || this.failure !== null || this.reported) {
            return;
        }
        let row: unknown;
        try {
            if (this.json !== null) {
                this.json.add(buf, bytes, start, end);
                return;
            }
            if (this.onRow !== null) {
                row = reader.read(buf, bytes, start, end);
            } else {
                this.result.rows.push(reader.read(buf, bytes, start, end));
                return;
            }
        } catch (e) {
            this.failure = { error: e };
            return;
        }
        // Outside the `try`: an error of a listener is not one of the query.
        this.onRow(row, this.result);
        if (this.keepRows) {
            this.result.rows.push(row);
        }
    }

    complete(tag: string): void {
        this.nextResult();
        if (this.json !== null) {
            this.result.json = this.json.finish();
            this.json = null;
        }
        this.result.addCommandComplete(tag);
    }

    error(err: Error): void {
        this.owner.queryRejected(this);
        this.fail(err);
    }

    ready(txnStatus: TxnStatus): void {
        this.reader = null;
        this.owner.queryDone(txnStatus);
        if (!this.reported) {
            this.reported = true;
            const callback = this.callback;
            if (this.failure !== null) {
                callback(this.failure.error, undefined);
            } else {
                callback(null, this.results !== null ? this.results : this.result);
            }
        }
    }
}
