// A node-postgres compatible Client on this driver's protocol code.
//
// The behaviour follows pg 8.23 (https://github.com/brianc/node-postgres,
// MIT), down to its error messages, because applications match on them.
// tests-pg/ sends the same calls through both and compares the answers.

import { EventEmitter } from 'node:events';
import {
    destroyConnection,
    pauseReading,
    refConnection,
    sendMore,
    sendRaw,
    startConnection,
    whenDrained,
    type Connection,
} from '../connection';
import type { PgNotice } from '../notice';
import type { Notification as CoreNotification, TxnStatus } from '../protocol/decoder';
import { resolveConfig, toConnectOptions, hideKey, type ClientConfig, type ResolvedConfig } from './config';
import { databaseError, noticeMessage, type NoticeMessage } from './errors';
import { Query as EventQuery } from './event-query';
import {
    QueryOperation,
    type Link,
    type Operation,
    type OperationSource,
    type QueryArrayConfig,
    type QueryJsonConfig,
    type QueryCallback,
    type QueryConfig,
} from './query';
import type { FieldDef } from './result';
import { PgConnection, Submitted, type Submittable } from './submit';
import { TypeOverrides, type TypeFormat, type TypeParser } from './types';
import { escapeIdentifier, escapeLiteral } from './utils';

export interface QueryResultBase {
    command: string;
    /** Null for commands that do not count rows (CREATE TABLE, BEGIN). */
    rowCount: number | null;
    oid: number;
    fields: FieldDef[];
}

export interface QueryResultRow {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [column: string]: any;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface QueryResult<R extends QueryResultRow = any> extends QueryResultBase {
    rows: R[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface QueryJsonResult extends QueryResultBase {
    /** The rows as JSON text in UTF-8, ready to be sent. */
    json: Buffer;
    rows: never[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface QueryArrayResult<R extends any[] = any[]> extends QueryResultBase {
    rows: R[];
}

export interface Notification {
    name: 'notification';
    length: number;
    processId: number;
    channel: string;
    payload: string;
}

export interface ClientEvents {
    connect: [];
    drain: [];
    end: [];
    error: [err: Error];
    notice: [notice: NoticeMessage];
    notification: [message: Notification];
}

/** `promise` as the class the application asked for. */
export function promiseAs<T>(promise: Promise<T>, asked: PromiseConstructorLike | undefined): Promise<T> {
    if (asked === undefined || asked === null) {
        return promise;
    }
    return (asked as unknown as PromiseConstructor).resolve(promise);
}

function nothing(): void {
    // An error nobody needs to hear of.
}

/** Report an error with the stack of the code that asked, not of the socket. */
export function ownStack(err: unknown): never {
    const capture = (Error as { captureStackTrace?: (target: object) => void }).captureStackTrace;
    if (typeof capture === 'function' && err instanceof Error) {
        capture(err);
    }
    throw err;
}

export class Client extends EventEmitter<ClientEvents> implements Link {
    /** `new Client.Query(...)`, the same as `new Query(...)`. */
    static readonly Query: typeof EventQuery = EventQuery;

    readonly user: string | undefined;
    readonly database: string | undefined;
    readonly port: number;
    readonly host: string;
    /** The server process of this connection; `pg_backend_pid()`. */
    processID: number | null = null;
    secretKey: number | null = null;
    ssl: ResolvedConfig['ssl'];
    readonly pipeline: boolean;
    /** Set by the pool. */
    release!: (err?: Error | boolean) => void;

    // Shared with the pool, not for applications.
    /** @internal */ _queryable: boolean = true;
    /** @internal */ _ending: boolean = false;
    /** @internal */ _ended: boolean = false;
    /** @internal */ _poolUseCount: number = 0;

    private readonly settings!: ResolvedConfig;
    /** Made when somebody asks for `client.connection`. */
    private outside!: PgConnection | null;
    private readonly typeOverrides: TypeOverrides;
    private readonly connectionTimeoutMillis: number;
    private core: Connection | null = null;
    private connecting: boolean = false;
    private connected: boolean = false;
    private connectCallback: ((err: Error | null) => void) | null = null;
    /** What connect() returned, until it is settled. */
    private connectPromise: Promise<this> | null = null;
    /** Terminate is on its way. */
    private closeSent: boolean = false;
    private readonly promiseClass: PromiseConstructorLike | undefined;
    private connectTimer: ReturnType<typeof setTimeout> | null = null;
    private readyForQuery: boolean = false;
    private hasExecuted: boolean = false;
    private activeQuery: Operation | null = null;
    private queryQueue: Operation[] = [];
    private readonly statements = new Map<string, string>();
    private txStatus: 'I' | 'T' | 'E' | null = null;

    constructor(config?: string | ClientConfig) {
        super();
        const settings = resolveConfig(config);
        // Keep the password and keys out of console.log(client).
        Object.defineProperty(this, 'settings', { value: settings, enumerable: false });
        Object.defineProperty(this, 'outside', { value: null, enumerable: false, writable: true });
        this.user = settings.user;
        this.database = settings.database;
        this.port = settings.port;
        this.host = settings.host;
        this.ssl = settings.ssl === false || settings.ssl === true ? settings.ssl : hideKey(settings.ssl);
        const c = config !== undefined && config !== null && typeof config !== 'string' ? config : {};
        this.typeOverrides = new TypeOverrides(c.types);
        this.pipeline = !!c.pipeline;
        this.promiseClass = c.Promise;
        this.connectionTimeoutMillis = c.connectionTimeoutMillis ? Number(c.connectionTimeoutMillis) : 0;
    }

    /** The settings in use, for programs that look them up. */
    get connectionParameters(): ResolvedConfig {
        return this.settings;
    }

    /** For query objects of other packages (see submit.ts). Of pg's own, it
     *  has what such objects use. */
    get connection(): PgConnection {
        if (this.outside === null) {
            const connection = new PgConnection({
                send: (bytes: Buffer): boolean => this.core !== null && sendMore(this.core, bytes),
                socket: (): unknown => this.core !== null ? this.core.stream : null,
                goodbye: (): void => {
                    if (this.core !== null) {
                        void this.core.close();
                    }
                },
                isEnding: (): boolean => this._ending,
            });
            connection.on('error', (err: Error) => { this.handleError(err); });
            this.outside = connection;
        }
        return this.outside;
    }

    get password(): ResolvedConfig['password'] {
        return this.settings.password;
    }

    // ─── Connecting ──────────────────────────────────────────────────────

    connect(): Promise<this>;
    connect(callback: (err: Error | null) => void): void;
    connect(callback?: (err: Error | null) => void): Promise<this> | void {
        if (callback !== undefined) {
            this.startConnecting(callback);
            return;
        }
        const promise = new Promise<this>((resolve, reject) => {
            this.startConnecting((err: Error | null) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(this);
                }
            });
        });
        if (this.connecting) {
            this.connectPromise = promise;
        }
        return promiseAs(promise, this.promiseClass);
    }

    private startConnecting(callback: (err: Error | null) => void): void {
        if (this.connecting || this.connected) {
            process.nextTick(() => {
                callback(new Error('Client has already been connected. You cannot reuse a client.'));
            });
            return;
        }
        this.connecting = true;
        this.connectCallback = callback;
        if (this.connectionTimeoutMillis > 0) {
            this.connectTimer = setTimeout(() => {
                const err = new Error('timeout expired');
                if (this.core !== null) {
                    destroyConnection(this.core, err);
                } else {
                    this.failConnecting(err);
                }
            }, this.connectionTimeoutMillis);
        }
        const password = this.settings.password;
        if (typeof password === 'function') {
            Promise.resolve().then(() => password()).then(
                (p: unknown) => {
                    if (p !== undefined && p !== null && typeof p !== 'string') {
                        this.failConnecting(new TypeError('Password must be a string'));
                    } else {
                        this.openSocket(p === null ? undefined : p as string | undefined);
                    }
                },
                (e: Error) => { this.failConnecting(e); }
            );
        } else {
            this.openSocket(password !== null ? password : undefined);
        }
    }

    private openSocket(password: string | undefined): void {
        if (this.connectCallback === null) {
            return; // end() or the timeout came first
        }
        const conn = startConnection(toConnectOptions(this.settings, password), {
            ready: (status: TxnStatus) => { this.handleConnected(status); },
            failed: (err: Error) => { this.failConnecting(err); },
            makeError: databaseError,
            makeNotice: noticeMessage,
        });
        this.core = conn;
        conn.on('error', (err: Error) => { this.handleError(err); });
        conn.on('close', () => { this.handleClose(); });
        conn.on('notice', (n: PgNotice) => { this.emit('notice', n as unknown as NoticeMessage); });
        conn.on('notification', (n: CoreNotification) => {
            this.emit('notification', {
                name: 'notification',
                length: 4 + 4 + Buffer.byteLength(n.channel, 'utf8') + 1 + Buffer.byteLength(n.payload, 'utf8') + 1,
                processId: n.pid,
                channel: n.channel,
                payload: n.payload,
            });
        });
    }

    private clearConnectTimer(): void {
        if (this.connectTimer !== null) {
            clearTimeout(this.connectTimer);
            this.connectTimer = null;
        }
    }

    private handleConnected(status: TxnStatus): void {
        this.clearConnectTimer();
        this.connecting = false;
        this.connected = true;
        const conn = this.core as Connection;
        this.processID = conn.backendPid;
        this.secretKey = conn.secretKey;
        this.setTransactionStatus(status);
        const callback = this.connectCallback;
        this.connectCallback = null;
        if (callback !== null) {
            callback(null);
        }
        this.emit('connect');
        // Not earlier: a query followed by end() in the callback is not sent.
        this.readyForQuery = true;
        this.sendNext();
    }

    /** Reports once; what follows a failed attempt is of no interest. */
    private failConnecting(err: Error): void {
        this.clearConnectTimer();
        this._queryable = false;
        const callback = this.connectCallback;
        this.connectCallback = null;
        this.failQueries(err);
        if (this.core === null) {
            this._ended = true;
        }
        if (callback !== null) {
            callback(err);
        }
    }

    // ─── Losing the connection ───────────────────────────────────────────

    /** The running query and those behind it. */
    private failQueries(err: Error): void {
        const queries = this.queryQueue;
        if (this.activeQuery !== null) {
            queries.unshift(this.activeQuery);
        }
        this.activeQuery = null;
        this.queryQueue = [];
        if (queries.length > 0) {
            process.nextTick(() => {
                for (let i = 0; i < queries.length; i++) {
                    queries[i].fail(err);
                }
            });
        }
    }

    /** The socket failed, or the server ended an idle session. */
    private handleError(err: Error): void {
        if (this.connecting) {
            return; // reported through failConnecting
        }
        const code = (err as Error & { code?: string }).code;
        if (this._ending && (code === 'ECONNRESET' || code === 'EPIPE')) {
            return; // the server was faster to close; 'end' follows
        }
        this._queryable = false;
        this.failQueries(err);
        this.emit('error', err);
    }

    private handleClose(): void {
        const err = new Error(this._ending ? 'Connection terminated' : 'Connection terminated unexpectedly');
        this.clearConnectTimer();
        this.failQueries(err);
        this._ended = true;
        this._queryable = false;
        if (this.outside !== null) {
            this.outside.emit('end');
        }
        process.nextTick(() => { this.emit('end'); });
        if (!this._ending && !this.connecting) {
            this.emit('error', err);
        }
    }

    // ─── Queries ─────────────────────────────────────────────────────────

    /** @internal */
    statementParsed(name: string, text: string): void {
        this.statements.set(name, text);
    }

    /** @internal */
    queryRejected(query: Operation): void {
        if (this.activeQuery === query) {
            this.activeQuery = null;
        }
    }

    /** @internal */
    queryDone(status: TxnStatus): void {
        this.activeQuery = null;
        this.setTransactionStatus(status);
        this.readyForQuery = true;
        // After the callback of the query that just ended, like pg.
        process.nextTick(() => { this.sendNext(); });
    }

    /** @internal */
    send(bytes: Buffer): boolean {
        return sendMore(this.core as Connection, bytes);
    }

    /** @internal */
    drained(callback: () => void): void {
        whenDrained(this.core as Connection, callback);
    }

    /** @internal */
    pauseReading(paused: boolean): void {
        pauseReading(this.core as Connection, paused);
    }

    private setTransactionStatus(status: TxnStatus): void {
        this.txStatus = status === 'idle' ? 'I' : status === 'in-transaction' ? 'T' : 'E';
    }

    /** `'I'` idle, `'T'` in a transaction, `'E'` in a failed one. */
    getTransactionStatus(): 'I' | 'T' | 'E' | null {
        return this.txStatus;
    }

    private sendNext(): void {
        if (!this.readyForQuery || !this._queryable || this.closeSent) {
            return;
        }
        const query = this.queryQueue.shift();
        if (query === undefined) {
            if (this.hasExecuted) {
                this.hasExecuted = false;
                this.emit('drain');
            }
            return;
        }
        this.hasExecuted = true;
        let bytes: Buffer;
        try {
            bytes = query.prepare(query.name ? this.statements.get(query.name) : undefined);
        } catch (e) {
            this.readyForQuery = false; // what the callback asks for waits behind it
            process.nextTick(() => {
                query.fail(e);
                this.readyForQuery = true;
                this.sendNext();
            });
            return;
        }
        this.readyForQuery = false;
        this.activeQuery = query;
        sendRaw(this.core as Connection, bytes, query);
    }

    /** Runs a cursor or a stream of this package, and returns it. */
    query<T extends OperationSource>(source: T): T;
    /** Runs a query object of another package, and returns it. */
    query<T extends Submittable>(source: T, callback?: QueryCallback): T;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query<R extends any[] = any[], I = any[]>(config: QueryArrayConfig<I>, values?: I): Promise<QueryArrayResult<R>>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query<I = any[]>(config: QueryJsonConfig<I>, values?: I): Promise<QueryJsonResult>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query<R extends QueryResultRow = any, I = any[]>(textOrConfig: string | QueryConfig<I>, values?: I): Promise<QueryResult<R>>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query<R extends QueryResultRow = any>(textOrConfig: string | QueryConfig, callback: (err: Error, result: QueryResult<R>) => void): void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query<R extends QueryResultRow = any, I = any[]>(text: string | QueryConfig<I>, values: I, callback: (err: Error, result: QueryResult<R>) => void): void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query(config: any, values?: any, callback?: any): any {
        if (config === null || config === undefined) {
            throw new TypeError('Client was passed a null or undefined query');
        }
        let done: QueryCallback | undefined = callback;
        let params: unknown[] | undefined = undefined;
        if (typeof values === 'function') {
            done = values as QueryCallback;
        } else if (values) {
            params = values as unknown[];
        }
        const settings = typeof config === 'string' ? { text: config } : config;
        if (config instanceof EventQuery) {
            if (config.callback === undefined) {
                config.callback = done;
            }
            this.enqueue(config._operation(this, this.typeOverrides));
            return config;
        }
        if (typeof settings._operation === 'function') {
            const operation = (config as OperationSource)._operation(this, this.typeOverrides);
            if (done !== undefined) {
                operation.callback = done;
            }
            this.enqueue(operation);
            return config;
        }
        if (typeof settings.submit === 'function') {
            if (!settings.callback && done !== undefined) {
                settings.callback = done;
            }
            this.enqueue(new Submitted(config as Submittable, this, this.connection, this.typeOverrides));
            return config;
        }
        if (done === undefined && typeof settings.callback === 'function') {
            done = settings.callback as QueryCallback;
        }
        if (done !== undefined) {
            if (typeof done !== 'function') {
                throw new TypeError('callback is not a function');
            }
            this.enqueue(new QueryOperation(settings, params, this.typeOverrides, this, done));
            return undefined;
        }
        return promiseAs(new Promise((resolve, reject) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            this.enqueue(new QueryOperation(settings, params, this.typeOverrides, this, (err: any, result: any) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(result);
                }
            }));
        }).catch(ownStack), this.promiseClass);
    }

    private enqueue(query: Operation): void {
        const timeout = query.queryTimeout > 0 ? query.queryTimeout : this.settings.queryTimeout;
        if (timeout > 0) {
            const callback = query.callback;
            const timer = setTimeout(() => {
                // Still waiting: take it out. Running: its answer is ignored.
                const at = this.queryQueue.indexOf(query);
                if (at >= 0) {
                    this.queryQueue.splice(at, 1);
                }
                const late = new Error('Query read timeout');
                if (query.timedOut !== undefined) {
                    query.timedOut(late);
                } else {
                    query.fail(late);
                }
                if (at < 0 && this.pipeline && this.core !== null) {
                    destroyConnection(this.core, null); // as in pg with this option
                }
            }, timeout);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            query.callback = (err: any, result: any) => {
                clearTimeout(timer);
                callback(err, result);
            };
        }
        if (!this._queryable || this._ending) {
            const message = !this._queryable && !this._ending
                ? 'Client has encountered a connection error and is not queryable'
                : 'Client was closed and is not queryable';
            process.nextTick(() => { query.fail(new Error(message)); });
            return;
        }
        this.queryQueue.push(query);
        this.sendNext();
    }

    // ─── Ending ──────────────────────────────────────────────────────────

    /** Close the connection. A query still running is given up. */
    end(): Promise<void>;
    end(callback: () => void): void;
    end(callback?: () => void): Promise<void> | void {
        this._ending = true;
        if (callback === undefined) {
            return promiseAs(new Promise<void>((resolve) => { this.finish(resolve); }), this.promiseClass);
        }
        this.finish(callback);
    }

    private finish(callback: () => void): void {
        const conn = this.core;
        if (this.connecting && this.connectPromise !== null) {
            // Who awaits connect() hears of it; who does not, need not.
            this.connectPromise.catch(nothing);
        }
        if (conn === null || this._ended) {
            if (this.connecting) {
                this.failConnecting(new Error('Connection terminated'));
            }
            callback();
            return;
        }
        conn.on('close', callback);
        if (this.closeSent) {
            return;
        }
        if (this.pipeline && this._queryable && (this.activeQuery !== null || this.queryQueue.length > 0)) {
            // As in pg: with this option the queries already given are answered first.
            this.once('drain', () => { this.closeSent = true; conn.close(); });
            return;
        }
        this.closeSent = true;
        if (!this._queryable || this.connecting || this.activeQuery !== null) {
            if (this.connecting) {
                this.failConnecting(new Error('Connection terminated'));
            }
            destroyConnection(conn, null);
        } else {
            conn.close();
        }
    }

    /** Whether this connection keeps the process running. */
    ref(): void {
        if (this.core !== null) {
            refConnection(this.core, true);
        }
    }

    unref(): void {
        if (this.core !== null) {
            refConnection(this.core, false);
        }
    }

    // ─── Types and quoting ───────────────────────────────────────────────

    /** Like `types.setTypeParser`, for this client only. */
    setTypeParser(oid: number, format: TypeFormat | TypeParser, parser?: TypeParser): void {
        this.typeOverrides.setTypeParser(oid, format, parser);
    }

    getTypeParser(oid: number, format?: TypeFormat): TypeParser {
        return this.typeOverrides.getTypeParser(oid, format);
    }

    escapeIdentifier(str: string): string {
        return escapeIdentifier(str);
    }

    escapeLiteral(str: string): string {
        return escapeLiteral(str);
    }
}
