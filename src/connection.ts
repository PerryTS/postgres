// Connection lifecycle and the simple-query protocol path.
//
// State lives in a module-level Map keyed by integer connection id, not on
// the Connection instance itself. This is the pattern required by Perry's
// AOT constraints: closures (e.g. the socket `'data'` callback) capture
// variables by value, so `this.foo = x` inside an event handler wouldn't
// propagate back to the instance. Every mutation goes through
// `CONN_STATES.get(id)` instead.
//
// C2 scope: startup handshake + cleartext auth + simple `query(sql)`. SCRAM
// and MD5 land in C3; extended query protocol + type codecs in C5.

import {
    BACKEND_AUTH,
    BACKEND_BACKEND_KEY_DATA,
    BACKEND_COMMAND_COMPLETE,
    BACKEND_DATA_ROW,
    BACKEND_EMPTY_QUERY_RESPONSE,
    BACKEND_ERROR_RESPONSE,
    BACKEND_NOTICE_RESPONSE,
    BACKEND_PARAMETER_STATUS,
    BACKEND_READY_FOR_QUERY,
    BACKEND_ROW_DESCRIPTION,
} from './protocol/messages';
import { MessageReader } from './protocol/reader';
import {
    writeBind,
    writeCopyFail,
    writeDescribe,
    writeExecute,
    writeParse,
    writePasswordMessage,
    writePasswordRaw,
    writeQuery,
    writeSSLRequest,
    writeStartupMessage,
    writeSync,
    writeTerminate,
} from './protocol/writer';
import {
    AuthenticationRequest,
    BackendKeyData,
    decodeAuthentication,
    decodeBackendKeyData,
    decodeCommandComplete,
    decodeDataRow,
    decodeParameterStatus,
    decodeReadyForQuery,
    decodeRowDescription,
    FieldDescription,
    RawRow,
    TxnStatus,
} from './protocol/decoder';
import { registerDefaultCodecs } from './register-defaults';
import { decodeValue, encodeValue, pickDecoder } from './types/registry';
import { encodeParam, objectToText } from './types/params';
import { FORMAT_BINARY, FORMAT_TEXT } from './types/oids';
import {
    BACKEND_BIND_COMPLETE,
    BACKEND_CLOSE_COMPLETE,
    BACKEND_COPY_DATA,
    BACKEND_COPY_IN_RESPONSE,
    BACKEND_NO_DATA,
    BACKEND_PARAMETER_DESCRIPTION,
    BACKEND_PARSE_COMPLETE,
    BACKEND_PORTAL_SUSPENDED,
} from './protocol/messages';
import { PgError, decodeErrorFields, type PgErrorFields } from './error';
import { parsePgNotice, PgNotice } from './notice';
import { openSocket, isNodeLike, tuneSocket, Socket } from './transport/net-socket';
import { upgradeToTls } from './transport/upgrade-tls';
import { computeMD5Password } from './auth/md5';
import { scramContinue, scramInit, scramVerifyServerFinal, ScramState } from './auth/scram';
import { sendCancelRequest } from './cancel';
import { decodeNotification, Notification } from './protocol/decoder';
import { BACKEND_NOTIFICATION } from './protocol/messages';
import { isSqlQuery, type SqlQuery } from './sql';
import { resolveConnectOptions, type ResolveOptionsInput } from './env';

// ─── Public types ────────────────────────────────────────────────────────────

export interface ConnectOptions {
    host: string;
    port: number;
    user: string;
    database: string;
    /** Cleartext password for trust / cleartext auth paths. MD5 + SCRAM in C3. */
    password?: string;
    /** Sent as the Postgres `application_name` GUC — shows up in pg_stat_activity. */
    applicationName?: string;
    /** Command-line options for the server session, as in libpq's `options`:
     *  `-c search_path=app -c statement_timeout=5000`. */
    options?: string;
    /** Further settings for the session, sent in the startup message:
     *  `{ statement_timeout: '5000' }`. */
    startupParams?: Record<string, string>;
    /** Milliseconds to wait for the TCP connect + startup handshake.
     *  Default 10_000; 0 waits as long as it takes. */
    connectTimeoutMs?: number;
    /**
     * TLS configuration. Semantics mirror libpq `sslmode`:
     *   - `disable`     — never try TLS, fail if the only path is TLS.
     *   - `require`     — send SSLRequest; encrypt but do NOT verify the cert.
     *                     Fail if the server refuses TLS.
     *   - `verify-ca`   — encrypt and verify cert chain (treated the same as
     *                     verify-full in C4; a chain-only mode is a future add).
     *   - `verify-full` — encrypt and verify chain + hostname.
     * Default when `ssl` is omitted: no TLS (`disable`-like).
     */
    ssl?: {
        mode: 'disable' | 'require' | 'verify-ca' | 'verify-full';
        /** Further options for `tls.connect` (`ca`, `cert`, `key`,
         *  `servername`, ...). Node.js and Bun only; a program compiled by
         *  Perry refuses to connect rather than ignore them. */
        tls?: Record<string, unknown>;
        /** Start TLS at once instead of asking first (`sslnegotiation=direct`).
         *  Needs PostgreSQL 17; Node.js only. */
        direct?: boolean;
    };
    /** TCP keep-alive: true, or the idle time in milliseconds before the
     *  first probe. Off by default. */
    keepAlive?: boolean | number;
    /**
     * How aggressively the driver decodes Postgres values into typed
     * JS wrappers:
     *
     *   - `'rich'` (default): decode every supported OID into the
     *     idiomatic JS shape — `int8` → `bigint`, `numeric` → `Decimal`,
     *     `date`/`time`/`timestamp`/`interval` → typed wrappers,
     *     `json`/`jsonb` → parsed JS values, etc. The right choice for
     *     a GUI / ORM that needs to render or compute on values; the
     *     trade is per-cell wrapper allocation.
     *   - `'minimal'`: skip the wrapper allocation for the heavy types
     *     and return the raw Postgres text instead — `int8` → `string`,
     *     `numeric` → `string`, `date`/`time`/`timestamp`/`interval` →
     *     `string`. Matches `node-postgres`'s default behaviour and
     *     halves bulk-decode wall time on result sets dominated by
     *     those types. Other types (int2/int4/float, text family, bool,
     *     bytea, uuid, json, jsonb, arrays) decode the same way as
     *     in `'rich'` mode — those are either zero-cost or the parsed
     *     value really is the natural shape.
     */
    parseTypes?: 'rich' | 'minimal';
}

export interface QueryResult<T = Record<string, unknown>> {
    /** Column metadata: name, OID, type modifier, table OID, attnum, format. */
    fields: FieldDescription[];
    /**
     * Each row as an object keyed by column name, with values decoded
     * through the type registry. This is the "obvious" shape most consumers
     * want. Integers become `number`, int8 becomes `bigint`, `numeric`
     * becomes a `Decimal`, etc. See the registry in src/types/ for details.
     */
    rows: T[];
    /**
     * Same data as `rows` but in positional form — `unknown[][]`. Useful
     * for queries whose columns overlap on name (joins that return two
     * columns called `id`, for example) or for perf-sensitive loops that
     * avoid the per-row object allocation.
     */
    rowsArray: unknown[][];
    /**
     * Raw per-cell byte buffers as they arrived on the wire. `null` for
     * SQL NULL. Use when you need to round-trip bytes exactly (Tusk's
     * grid renderer reaches for this for bytea / jsonb previews).
     */
    rowsRaw: RawRow[];
    /** Raw command tag: "SELECT 5", "INSERT 0 3", "BEGIN", … */
    command: string;
    /** Rows affected, parsed from the command tag (0 when not applicable). */
    rowCount: number;
}

/** @deprecated Use `result.rowsArray` — kept for backward compatibility. */
export function rowsDecoded(result: QueryResult): unknown[][] {
    return result.rowsArray;
}

/** @deprecated Use `result.rows` — kept for backward compatibility. */
export function toObjects(result: QueryResult): Record<string, unknown>[] {
    return result.rows as Record<string, unknown>[];
}

// ─── Internal connection state ───────────────────────────────────────────────

type ConnectionStatus =
    | 'connecting'       // TCP in flight, not yet handshaking
    | 'ssl-requesting'   // SSLRequest sent, waiting for 1-byte response
    | 'ssl-upgrading'    // 'S' received, TLS handshake in progress
    | 'authenticating'   // Startup / auth exchange
    | 'ready'            // idle, ready for queries
    | 'querying'         // query in flight
    | 'closed';

interface PendingQuery {
    resolve: (r: QueryResult) => void;
    reject: (e: Error) => void;
    fields: FieldDescription[];
    rowsRaw: RawRow[];
    commandTag: string;
    rowCount: number;
    error: Error | null;
    /** Sent with Parse / Bind / Execute / Sync rather than Query. */
    extended: boolean;
}

/**
 * Receives one query's messages as they arrive, for callers that build
 * their own result (the pg-compatible client). Not part of the public API.
 */
export interface QuerySink {
    /** Sent as Parse/Bind/Execute/Sync rather than as a simple query. */
    readonly extended: boolean;
    parsed(): void;
    /** RowDescription payload. */
    fields(payload: Buffer): void;
    /** DataRow payload: `buf[start..end)`; `bytes` is the same memory. */
    row(buf: Buffer, bytes: Uint8Array, start: number, end: number): void;
    complete(tag: string): void;
    /** The server rejected the query. `ready` still follows, unless the
     *  error closes the connection. */
    error(err: Error): void;
    /** ReadyForQuery: this query is over and the next one may be sent. */
    ready(txnStatus: TxnStatus): void;

    // For queries that take several round trips (cursors, COPY). A sink
    // without them is one that sent all of its messages at once.

    /** The statement returns no rows. */
    noData?(): void;
    /** The row limit of an Execute was reached; the portal has more. */
    suspended?(): void;
    /** The query text was empty. Takes the place of `complete`. */
    emptyQuery?(): void;
    /** The server waits for COPY data. Without this the COPY is refused. */
    copyIn?(): void;
    /** COPY data from the server: `buf[start..end)`. */
    copyData?(buf: Buffer, start: number, end: number): void;
    /** Everything that arrived together has been handed over. */
    chunkEnd?(): void;
}

/** How `startConnection` reports. Not part of the public API. */
export interface ConnectionHooks {
    ready(txnStatus: TxnStatus): void;
    failed(err: Error): void;
    makeError(fields: PgErrorFields, length: number): Error;
    makeNotice(payload: Buffer): unknown;
}

/** A query waiting for its turn. Postgres answers one at a time, so the
 *  next is sent when the server reports ReadyForQuery. */
interface QueuedQuery {
    bytes: Buffer;
    pending: PendingQuery;
}

interface StartupGate {
    resolve: () => void;
    reject: (e: Error) => void;
    settled: boolean;
}

interface ConnState {
    id: number;
    sock: Socket;
    opts: ConnectOptions;
    reader: MessageReader;
    status: ConnectionStatus;
    backendPid: number;
    secretKey: number;
    // `Map` rather than `Record<string, string>`: Perry's native codegen
    // doesn't lower dynamic bracket-indexing (`obj[name]`) on plain objects,
    // so every lookup and write needs to go through Map's method dispatch.
    paramStatus: Map<string, string>;
    txnStatus: TxnStatus;
    startupGate: StartupGate | null;
    pending: PendingQuery | null;
    /** Set while a query of `sendRaw` runs; `pending` is null then. */
    sink: QuerySink | null;
    hooks: ConnectionHooks | null;
    queue: QueuedQuery[];
    noticeHandlers: Array<(n: PgNotice) => void>;
    paramHandlers: Array<(k: string, v: string) => void>;
    errorHandlers: Array<(e: Error) => void>;
    notificationHandlers: Array<(n: Notification) => void>;
    closeHandlers: Array<() => void>;
    /** The server or the socket reported a failure this connection cannot
     *  survive; the 'close' event is still on its way. */
    broken: boolean;
    connection: Connection;
    /** SCRAM-SHA-256 state once AuthenticationSASL arrives. */
    scram: ScramState | null;
    /** Stable reference to the current 'data' listener so we can
     *  remove it before a TLS upgrade (Node requires this to avoid
     *  racing the TLS engine for handshake bytes). */
    dataListener: (chunk: Buffer) => void;
}

let NEXT_CONN_ID = 1;
const CONN_STATES = new Map<number, ConnState>();

// ─── Connection class ────────────────────────────────────────────────────────

export class Connection {
    private readonly _id: number;

    // Populated as BackendKeyData / ParameterStatus arrive during startup.
    public backendPid: number = 0;
    public secretKey: number = 0;

    constructor(id: number) {
        this._id = id;
    }

    /** Internal — module-level code uses this to reach the state map. */
    _stateId(): number {
        return this._id;
    }

    /** Server-reported parameter (e.g. `server_version`, `TimeZone`). */
    parameter(name: string): string | undefined {
        const st = CONN_STATES.get(this._id);
        if (st === undefined) {
            return undefined;
        }
        return st.paramStatus.get(name);
    }

    /**
     * Run a query and return the full result. Accepts three shapes:
     *
     *   conn.query('SELECT 1')                       // simple protocol
     *   conn.query('SELECT $1::int4', [42])          // extended protocol
     *   conn.query(sql`SELECT $1::int4`, [42])       // template tag
     *   conn.query(sql`SELECT * FROM t WHERE id = ${id}`)  // params embedded
     *
     * With `params` omitted and the string simple, we use the Postgres
     * simple query protocol ('Q' — good for DDL, SET, multi-statement text).
     * Otherwise we use the extended protocol (Parse/Bind/Execute/Sync)
     * with text-format parameter encoding. Typed `paramOids` pin the
     * Postgres type for each placeholder; when omitted the server infers.
     */
    query<T = Record<string, unknown>>(
        sql: string | SqlQuery,
        params?: unknown[],
        paramOids?: number[]
    ): Promise<QueryResult<T>> {
        let text: string;
        // Perry's native codegen surfaces omitted optional parameters as a
        // nanbox-undefined that `typeof` reports as `"number"` and `===
        // undefined` treats as non-undefined. Check `typeof === 'object'`
        // (arrays are objects) to tell a real params array apart from the
        // missing-arg sentinel; this is also a no-op on Node/bun.
        const paramsProvided = typeof params === 'object';
        let effectiveParams: unknown[] | undefined = paramsProvided ? params : undefined;
        if (isSqlQuery(sql)) {
            text = sql.text;
            if (effectiveParams === undefined) {
                effectiveParams = sql.params;
            }
        } else {
            text = sql;
        }
        if (effectiveParams === undefined) {
            return runSimpleQuery(this._id, text) as Promise<QueryResult<T>>;
        }
        return runExtendedQuery(
            this._id,
            text,
            effectiveParams,
            paramOids !== undefined ? paramOids : []
        ) as Promise<QueryResult<T>>;
    }

    /**
     * Run `cb` inside a `BEGIN` / `COMMIT` block. If `cb` throws, the
     * connection is rolled back and the error propagates. Nested calls
     * are NOT supported — use explicit SAVEPOINT queries inside `cb` if
     * you need nested transaction semantics.
     */
    async transaction<T>(cb: (conn: Connection) => Promise<T>): Promise<T> {
        await this.query('BEGIN');
        try {
            const result = await cb(this);
            await this.query('COMMIT');
            return result;
        } catch (e) {
            try {
                await this.query('ROLLBACK');
            } catch (_rollbackErr) {
                // Ignore rollback errors — the original error is what the
                // caller needs to see, and ROLLBACK can fail if the connection
                // is already dead.
            }
            throw e;
        }
    }

    /**
     * False once the connection is closed, or is known to be about to close
     * (a FATAL error from the server, a socket error). Such a connection
     * never becomes usable again.
     */
    isOpen(): boolean {
        const st = CONN_STATES.get(this._id);
        return st !== undefined && !st.broken && st.status !== 'closed';
    }

    /** The socket, for programs that reach for it as in pg. @internal */
    get stream(): Socket | null {
        const st = CONN_STATES.get(this._id);
        return st !== undefined ? st.sock : null;
    }

    /** Clean shutdown. Sends Terminate ('X'), then closes the socket. */
    close(): Promise<void> {
        return closeConnection(this._id);
    }

    /**
     * Send a Postgres CancelRequest on a separate fresh TCP connection.
     * The in-flight query (if any) rejects with a `PgError` carrying
     * SQLSTATE `57014` once the server processes the cancel. Fire-and-forget
     * — resolves when we've flushed the 16-byte request, not when the
     * server has actually acted (there's no server reply on the cancel
     * channel).
     *
     * Safe to call when no query is running — the server's cancel handler
     * is a no-op if the target backend is idle.
     */
    cancel(): Promise<void> {
        const st = CONN_STATES.get(this._id);
        if (st === undefined) {
            return Promise.resolve();
        }
        return sendCancelRequest(st.opts.host, st.opts.port, st.backendPid, st.secretKey);
    }

    on(event: 'notice', cb: (n: PgNotice) => void): void;
    on(event: 'parameter', cb: (k: string, v: string) => void): void;
    on(event: 'error', cb: (e: Error) => void): void;
    on(event: 'notification', cb: (n: Notification) => void): void;
    /** Fires once, however the connection ended: `close()`, the server, the network. */
    on(event: 'close', cb: () => void): void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(event: string, cb: (...args: any[]) => void): void {
        const st = CONN_STATES.get(this._id);
        if (st === undefined) {
            return;
        }
        if (event === 'notice') {
            st.noticeHandlers.push(cb as (n: PgNotice) => void);
        } else if (event === 'parameter') {
            st.paramHandlers.push(cb as (k: string, v: string) => void);
        } else if (event === 'error') {
            st.errorHandlers.push(cb as (e: Error) => void);
        } else if (event === 'notification') {
            st.notificationHandlers.push(cb as (n: Notification) => void);
        } else if (event === 'close') {
            st.closeHandlers.push(cb as () => void);
        }
    }
}

// ─── Public entry point ──────────────────────────────────────────────────────

/**
 * Open a connection, run the startup handshake and authentication, and
 * resolve once the server reports ReadyForQuery. Rejects with a `PgError`
 * (server-side failure) or plain `Error` (socket / local) otherwise.
 *
 * Accepts three input shapes, all equivalent:
 *
 *   - Explicit options:   `connect({ host, port, user, database, ... })`
 *   - URL / DSN:          `connect('postgres://user:pw@host:5432/db')`
 *   - URL + overrides:    `connect({ url: 'postgres://...', password: '...' })`
 *
 * When fields are missing from the explicit options / URL, they fall back
 * to the libpq environment variables (PGHOST, PGPORT, PGUSER, PGPASSWORD,
 * PGDATABASE, PGAPPNAME, PGSSLMODE, PGCONNECT_TIMEOUT).
 */
export function connect(
    input: string | ConnectOptions | ResolveOptionsInput
): Promise<Connection> {
    // Prime the OID → codec registry. Idempotent (guarded by an internal
    // `registered` flag). Lives here because Perry's AOT module loader
    // doesn't execute the top-level body of a side-effect-only import,
    // so we have to make the registration reachable from the call graph
    // of any reachable export.
    registerDefaultCodecs();

    const opts: ConnectOptions =
        typeof input === 'string'
            ? resolveConnectOptions({ url: input })
            : isFullyResolved(input)
            ? (input as ConnectOptions)
            : resolveConnectOptions(input);
    return new Promise<Connection>((resolve, reject) => {
        // Filled in before any callback can run: sockets report later.
        const holder: { conn: Connection | null } = { conn: null };
        holder.conn = openConnection(opts, null, {
            resolve: () => { resolve(holder.conn as Connection); },
            reject: reject,
            settled: false,
        });
    });
}

/**
 * Open a connection for a caller that handles raw messages (see
 * `QuerySink`). Returns at once; `hooks.ready` or `hooks.failed` follows.
 * Not part of the public API.
 */
export function startConnection(opts: ConnectOptions, hooks: ConnectionHooks): Connection {
    return openConnection(opts, hooks, {
        resolve: () => {},
        reject: (e: Error) => { hooks.failed(e); },
        settled: false,
    });
}

/** Send prepared messages; the answers go to `sink`. The caller waits for
 *  `sink.ready` before it sends the next query. Not part of the public API. */
export function sendRaw(conn: Connection, bytes: Buffer, sink: QuerySink): void {
    const st = CONN_STATES.get(conn._stateId());
    if (st === undefined || st.status !== 'ready') {
        throw new Error('connection not ready');
    }
    st.status = 'querying';
    st.sink = sink;
    if (bytes.length > 0) {
        st.sock.write(bytes);
    }
}

/** More messages for the query that runs. False when the socket is full; see
 *  `whenDrained`. Not part of the public API. */
export function sendMore(conn: Connection, bytes: Buffer): boolean {
    const st = CONN_STATES.get(conn._stateId());
    if (st === undefined || st.status !== 'querying') {
        return true; // the connection is gone; that is reported separately
    }
    return (st.sock.write(bytes) as unknown) !== false;
}

/** Call `callback` once the socket has sent what it holds. Not part of the public API. */
export function whenDrained(conn: Connection, callback: () => void): void {
    const st = CONN_STATES.get(conn._stateId());
    if (st !== undefined) {
        const sock = st.sock as unknown as { once: (event: string, f: () => void) => void };
        sock.once('drain', callback);
    }
}

/** Stop or resume reading from the server. Not part of the public API. */
export function pauseReading(conn: Connection, paused: boolean): void {
    const st = CONN_STATES.get(conn._stateId());
    if (st === undefined || st.status === 'closed') {
        return;
    }
    const sock = st.sock as unknown as { pause: () => void; resume: () => void };
    if (paused) {
        sock.pause();
    } else {
        sock.resume();
    }
}

/** Drop the connection without a goodbye. `err`, if any, is reported as a
 *  socket error would be. Not part of the public API. */
export function destroyConnection(conn: Connection, err: Error | null): void {
    const id = conn._stateId();
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    if (err !== null) {
        onSocketError(id, err);
    }
    st.broken = true;
    st.sock.destroy();
}

/** Keep the process alive for this connection, or not. Not part of the public API. */
export function refConnection(conn: Connection, keep: boolean): void {
    const st = CONN_STATES.get(conn._stateId());
    if (st === undefined) {
        return;
    }
    const sock = st.sock as unknown as { ref?: () => void; unref?: () => void };
    if (keep && typeof sock.ref === 'function') {
        sock.ref();
    } else if (!keep && typeof sock.unref === 'function') {
        sock.unref();
    }
}

/** Shared by both ways to connect. */
function openConnection(opts: ConnectOptions, hooks: ConnectionHooks | null, gate: StartupGate): Connection {
    const id = NEXT_CONN_ID;
    NEXT_CONN_ID += 1;

    const sock = openSocket(opts.host, opts.port);
    const conn = new Connection(id);

    const dataListener = (chunk: Buffer): void => {
        onSocketData(id, chunk);
    };
    const connectTimeoutMs = opts.connectTimeoutMs !== undefined ? opts.connectTimeoutMs : 10000;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    if (connectTimeoutMs > 0) {
        handshakeTimer = setTimeout(() => {
            failStartup(id, new Error('connection timeout after ' + connectTimeoutMs + 'ms'));
            // Nobody will use it any more; don't keep the socket open.
            sock.destroy();
        }, connectTimeoutMs);
    }
    const clearHandshakeTimer = (): void => {
        if (handshakeTimer !== null) {
            clearTimeout(handshakeTimer);
            handshakeTimer = null;
        }
    };
    const state: ConnState = {
        id: id,
        sock: sock,
        opts: opts,
        reader: new MessageReader(),
        status: 'connecting',
        backendPid: 0,
        secretKey: 0,
        paramStatus: new Map<string, string>(),
        txnStatus: 'idle',
        // Clear the timer as soon as startup settles either way.
        startupGate: {
            resolve: () => {
                clearHandshakeTimer();
                gate.resolve();
            },
            reject: (e: Error) => {
                clearHandshakeTimer();
                gate.reject(e);
            },
            settled: false,
        },
        pending: null,
        sink: null,
        hooks: hooks,
        queue: [],
        noticeHandlers: [],
        paramHandlers: [],
        errorHandlers: [],
        notificationHandlers: [],
        closeHandlers: [],
        broken: false,
        connection: conn,
        scram: null,
        dataListener: dataListener,
    };
    CONN_STATES.set(id, state);

    // Per Perry AOT, these callbacks don't touch `this`; they look up
    // state by id from the module-level map.
    sock.on('connect', () => {
        onSocketConnect(id);
    });
    sock.on('data', dataListener);
    sock.on('error', (err: Error | string) => {
        clearHandshakeTimer();
        onSocketError(id, err);
    });
    sock.on('close', () => {
        clearHandshakeTimer();
        onSocketClose(id);
    });
    return conn;
}

// ─── Socket event handlers (module-level per Perry constraints) ──────────────

function onSocketConnect(id: number): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    tuneSocket(st.sock, st.opts.keepAlive);
    if (st.opts.ssl !== undefined && st.opts.ssl.mode !== 'disable') {
        if (st.opts.ssl.direct === true) {
            startTls(id);
            return;
        }
        // Postgres negotiates TLS mid-stream: send SSLRequest on plain TCP,
        // read one byte ('S' or 'N'), then upgrade if 'S'.
        st.status = 'ssl-requesting';
        st.sock.write(writeSSLRequest());
        return;
    }
    sendStartup(id);
}

/** Send the StartupMessage and transition into the auth phase. */
function sendStartup(id: number): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    st.status = 'authenticating';

    const params: Record<string, string> = {
        user: st.opts.user,
        database: st.opts.database,
    };
    if (st.opts.applicationName !== undefined) {
        params.application_name = st.opts.applicationName;
    }
    if (st.opts.options !== undefined && st.opts.options !== '') {
        params.options = st.opts.options;
    }
    if (st.opts.startupParams !== undefined) {
        const extra = st.opts.startupParams;
        const names = Object.keys(extra);
        for (let i = 0; i < names.length; i++) {
            params[names[i]] = extra[names[i]];
        }
    }
    // `client_encoding=UTF8` is the default on all modern servers, but
    // we pin it so text decoding is predictable in the codec layer.
    params.client_encoding = 'UTF8';

    st.sock.write(writeStartupMessage(params));
}

function onSocketData(id: number, chunk: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    if (st.status === 'ssl-requesting') {
        handleSSLNegotiationByte(id, chunk);
        return;
    }
    st.reader.read(chunk, (buf: Buffer, bytes: Uint8Array, type: number, start: number, end: number): boolean => {
        if (type === BACKEND_DATA_ROW) {
            // By far the most frequent message; skip the dispatch below.
            if (st.sink !== null) {
                st.sink.row(buf, bytes, start, end);
            } else if (st.hooks !== null) {
                unexpected(id, type);
            } else if (st.pending !== null) {
                st.pending.rowsRaw.push(decodeDataRow(buf.subarray(start, end)));
            }
            return true;
        }
        if (type === BACKEND_COPY_DATA) {
            if (st.sink !== null && st.sink.copyData !== undefined) {
                st.sink.copyData(buf, start, end);
            } else if (st.sink === null && st.hooks !== null) {
                unexpected(id, type);
            }
            return true;
        }
        if (st.sink !== null) {
            // Part of every answer; no view of the payload is needed.
            if (type === BACKEND_COMMAND_COMPLETE) {
                st.sink.complete(buf.toString('utf8', start, end - 1));
                return true;
            }
            if (type === BACKEND_BIND_COMPLETE || type === BACKEND_CLOSE_COMPLETE) {
                return true;
            }
        }
        handleMessage(id, type, buf.subarray(start, end));
        return st.status !== 'closed';
    });
    if (st.sink !== null && st.sink.chunkEnd !== undefined) {
        st.sink.chunkEnd();
    }
}

/**
 * The server's reply to SSLRequest is a single byte:
 *   0x53 'S' — "starting TLS"; client must begin a TLS handshake.
 *   0x4E 'N' — "plain only"; client either falls back or fails.
 *
 * Any bytes beyond the first belong to the TLS handshake (on 'S') and
 * are handled by the TLS layer, not here — we just start the upgrade.
 */
function handleSSLNegotiationByte(id: number, chunk: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined || chunk.length === 0) {
        return;
    }
    const first = chunk.readUInt8(0);
    if (first === 0x53) {
        startTls(id);
        return;
    }
    if (first === 0x4E) {
        // Server refuses TLS. Fail iff the caller required it; in practice
        // we only reach this code path when ssl was requested, so always fail.
        const mode = st.opts.ssl !== undefined ? st.opts.ssl.mode : 'disable';
        const err = new Error(
            st.hooks !== null
                ? 'The server does not support SSL connections'
                : "server does not support SSL but sslmode='" + mode + "'"
        );
        failStartup(id, err);
        st.sock.destroy();
        return;
    }
    failStartup(id, new Error('unexpected SSL negotiation byte: 0x' + first.toString(16)));
    st.sock.destroy();
}

function startTls(id: number): void {
    const st = CONN_STATES.get(id);
    if (st !== undefined) {
        st.status = 'ssl-upgrading';
        const mode = st.opts.ssl !== undefined ? st.opts.ssl.mode : 'disable';
        const verify = mode === 'verify-ca' || mode === 'verify-full';
        // On Node, detach our plain-socket 'data' listener BEFORE the
        // upgrade: `tls.connect({socket})` otherwise races our listener
        // for the raw TLS handshake bytes and the handshake never
        // completes. On Perry the upgrade is in-place at the stdlib
        // level — the existing 'data' listener keeps firing with
        // post-handshake plaintext, so detach/re-attach would only
        // double-fire (and on Perry, `typeof sock.removeListener` reads
        // as undefined anyway, since stdlib methods aren't enumerable).
        if (isNodeLike()) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const sockAny = st.sock as any;
            if (typeof sockAny.removeListener === 'function') {
                sockAny.removeListener('data', st.dataListener);
            } else if (typeof sockAny.off === 'function') {
                sockAny.off('data', st.dataListener);
            }
        }
        // Drive the upgrade through `await` rather than `.then(...)`.
        // On Perry, `.then` on the Promise returned by an async function
        // (and on stdlib-returned Promises) reads as undefined and never
        // fires. `await` is the only thing that drives them. We forward
        // to a fire-and-forget async helper so this sync function still
        // returns void.
        runUpgrade(id, st.opts.host, verify);
    }
}

/**
 * Fire-and-forget async helper that drives the TLS upgrade through `await`
 * (the only mechanism that wakes Perry-stdlib promise resolutions —
 * see comment in `transport/upgrade-tls.ts`). Errors are funnelled into
 * `failStartup` and the socket destroyed, mirroring the prior
 * `.then/.catch` shape.
 */
async function runUpgrade(id: number, host: string, verify: boolean): Promise<void> {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    try {
        const newSock: Socket = await upgradeToTls(st.sock, {
            servername: host,
            verify: verify,
            tls: st.opts.ssl !== undefined ? st.opts.ssl.tls : undefined,
        });
        onUpgradeComplete(id, newSock);
    } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        failStartup(id, err);
        st.sock.destroy();
    }
}

/**
 * Called once `upgradeToTls` resolves. On Node the returned socket is a
 * different object (a TLSSocket wrapping the plain socket), so we must
 * rewire listeners. On Perry the same handle is reused and no rewiring
 * is needed.
 */
function onUpgradeComplete(id: number, newSock: Socket): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    if (newSock !== st.sock) {
        // Node path: TLSSocket is a different object. Rewire every listener.
        st.sock = newSock;
        newSock.on('data', st.dataListener);
        newSock.on('error', (err: Error | string) => {
            onSocketError(id, err);
        });
        newSock.on('close', () => {
            onSocketClose(id);
        });
    }
    // Perry path (newSock === st.sock): the original 'data' listener was
    // never detached (see handleSSLNegotiationByte), so don't re-attach
    // — doing so would double-fire every post-handshake frame.
    sendStartup(id);
}

function onSocketError(id: number, err: Error | string): void {
    const asError = typeof err === 'string' ? new Error(err) : err;
    failStartup(id, asError);
    const st = CONN_STATES.get(id);
    if (st !== undefined) {
        st.broken = true;
        // The queries first: an error handler may throw.
        rejectAll(st, asError);
        for (let i = 0; i < st.errorHandlers.length; i++) {
            st.errorHandlers[i](asError);
        }
    }
}

/** The connection is gone: fail the running query and everything behind it. */
function rejectAll(st: ConnState, err: Error): void {
    const queued = st.queue;
    st.queue = [];
    if (st.pending !== null) {
        // Pull the reject closure out of the state object into a local
        // right before calling — Perry's native codegen doesn't wake
        // awaiters when a Promise resolver is invoked via a chained
        // property access on a shared state slot.
        const rj = st.pending.reject;
        st.pending = null;
        rj(err);
    }
    for (let i = 0; i < queued.length; i++) {
        const rj = queued[i].pending.reject;
        rj(err);
    }
}

function onSocketClose(id: number): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    st.status = 'closed';
    st.sink = null;
    // Surface as an error to anyone waiting on startup or a query.
    const err = new Error('connection closed');
    failStartup(id, err);
    rejectAll(st, err);
    CONN_STATES.delete(id);
    for (let i = 0; i < st.closeHandlers.length; i++) {
        st.closeHandlers[i]();
    }
}

// ─── Frame dispatch ──────────────────────────────────────────────────────────


/** The pg entry reports an answer nobody asked for: the client and the server
 *  disagree about what comes next, so the connection is of no more use. */
function unexpected(id: number, t: number): boolean {
    let name = '';
    if (t === BACKEND_PARSE_COMPLETE) name = 'parseComplete';
    else if (t === BACKEND_COMMAND_COMPLETE) name = 'commandComplete';
    else if (t === BACKEND_ROW_DESCRIPTION) name = 'rowDescription';
    else if (t === BACKEND_DATA_ROW) name = 'dataRow';
    else if (t === BACKEND_PORTAL_SUSPENDED) name = 'portalSuspended';
    else if (t === BACKEND_EMPTY_QUERY_RESPONSE) name = 'emptyQuery';
    else if (t === BACKEND_COPY_IN_RESPONSE) name = 'copyInResponse';
    else if (t === BACKEND_COPY_DATA) name = 'copyData';
    if (name === '') {
        return false;
    }
    onSocketError(id, new Error('Received unexpected ' + name + ' message from backend.'));
    return true;
}

function handleMessage(id: number, t: number, payload: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    const sink = st.sink;
    if (sink !== null) {
        if (t === BACKEND_PARSE_COMPLETE) {
            sink.parsed();
            return;
        }
        if (t === BACKEND_ROW_DESCRIPTION) {
            sink.fields(payload);
            return;
        }
        if (t === BACKEND_NO_DATA && sink.noData !== undefined) {
            sink.noData();
            return;
        }
        if (t === BACKEND_PORTAL_SUSPENDED && sink.suspended !== undefined) {
            sink.suspended();
            return;
        }
        if (t === BACKEND_EMPTY_QUERY_RESPONSE && sink.emptyQuery !== undefined) {
            sink.emptyQuery();
            return;
        }
        if (t === BACKEND_COPY_IN_RESPONSE && sink.copyIn !== undefined) {
            sink.copyIn();
            return;
        }
    }
    if (sink === null && st.hooks !== null && unexpected(id, t)) {
        return;
    }
    if (t === BACKEND_AUTH) {
        handleAuth(id, decodeAuthentication(payload));
    } else if (t === BACKEND_BACKEND_KEY_DATA) {
        handleBackendKeyData(id, decodeBackendKeyData(payload));
    } else if (t === BACKEND_PARAMETER_STATUS) {
        handleParameterStatus(id, payload);
    } else if (t === BACKEND_READY_FOR_QUERY) {
        handleReadyForQuery(id, payload);
    } else if (t === BACKEND_ROW_DESCRIPTION) {
        handleRowDescription(id, payload);
    } else if (t === BACKEND_COMMAND_COMPLETE) {
        handleCommandComplete(id, payload);
    } else if (t === BACKEND_EMPTY_QUERY_RESPONSE) {
        handleEmptyQuery(id);
    } else if (
        t === BACKEND_PARSE_COMPLETE
        || t === BACKEND_BIND_COMPLETE
        || t === BACKEND_CLOSE_COMPLETE
        || t === BACKEND_NO_DATA
        || t === BACKEND_PARAMETER_DESCRIPTION
        || t === BACKEND_PORTAL_SUSPENDED
    ) {
        // Informational — no data to collect, no state to advance here.
        // ParseComplete / BindComplete / CloseComplete fire for the
        // extended protocol; the query completes when ReadyForQuery arrives.
        // PortalSuspended is for row-by-row pagination (maxRows > 0) —
        // not exercised by runExtendedQuery (which uses maxRows=0).
    } else if (t === BACKEND_COPY_IN_RESPONSE) {
        // COPY ... FROM STDIN: this driver has no data to send. Say so, or
        // the server waits forever; it answers with an error.
        st.sock.write(writeCopyFail('No source stream defined'));
        if ((st.sink !== null && st.sink.extended) || (st.pending !== null && st.pending.extended)) {
            // The Sync sent with the query was ignored while copying.
            st.sock.write(writeSync());
        }
    } else if (t === BACKEND_ERROR_RESPONSE) {
        handleErrorResponse(id, payload);
    } else if (t === BACKEND_NOTICE_RESPONSE) {
        handleNoticeResponse(id, payload);
    } else if (t === BACKEND_NOTIFICATION) {
        handleNotification(id, payload);
    } else if (st.hooks !== null && st.status === 'authenticating') {
        // Not a Postgres server, most likely.
        failStartup(id, new Error('received invalid response: ' + t.toString(16)));
        st.sock.destroy();
    }
    // Later, unrecognized message types are ignored — forward-compat with future
    // Postgres versions that add new response types.
}

// ─── Startup / auth ──────────────────────────────────────────────────────────

function handleAuth(id: number, auth: AuthenticationRequest): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    if (auth.kind === 'ok') {
        // Server accepted. Await further ParameterStatus / BackendKeyData /
        // ReadyForQuery before resolving the startup promise.
        return;
    }
    if (auth.kind === 'cleartext-password') {
        if (st.opts.password === undefined) {
            failStartup(id, new Error('server requires cleartext password but none provided'));
            st.sock.destroy();
            return;
        }
        st.sock.write(writePasswordMessage(st.opts.password));
        return;
    }
    if (auth.kind === 'md5-password') {
        if (st.opts.password === undefined) {
            failStartup(id, new Error('server requires md5 password but none provided'));
            st.sock.destroy();
            return;
        }
        const md5 = computeMD5Password(st.opts.user, st.opts.password, auth.salt);
        st.sock.write(writePasswordMessage(md5));
        return;
    }
    if (auth.kind === 'sasl') {
        if (st.opts.password === undefined) {
            failStartup(id, new Error(st.hooks !== null
                ? 'SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string'
                : 'server requires SCRAM password but none provided'));
            st.sock.destroy();
            return;
        }
        try {
            const init = scramInit(st.opts.user, st.opts.password, auth.mechanisms);
            st.scram = init.state;
            st.sock.write(writePasswordRaw(init.initialResponsePayload));
        } catch (e) {
            failStartup(id, e as Error);
            st.sock.destroy();
        }
        return;
    }
    if (auth.kind === 'sasl-continue') {
        if (st.scram === null) {
            failStartup(id, new Error('SASL continue received before SASL init'));
            st.sock.destroy();
            return;
        }
        try {
            const clientFinal = scramContinue(st.scram, auth.data);
            st.sock.write(writePasswordRaw(clientFinal));
        } catch (e) {
            failStartup(id, e as Error);
            st.sock.destroy();
        }
        return;
    }
    if (auth.kind === 'sasl-final') {
        if (st.scram === null) {
            failStartup(id, new Error('SASL final received before SASL init'));
            st.sock.destroy();
            return;
        }
        try {
            scramVerifyServerFinal(st.scram, auth.data);
        } catch (e) {
            failStartup(id, e as Error);
            st.sock.destroy();
        }
        return;
    }
    if (auth.kind === 'kerberos-v5' || auth.kind === 'gss' || auth.kind === 'sspi') {
        failStartup(id, new Error('auth method "' + auth.kind + '" is not supported'));
        st.sock.destroy();
        return;
    }
    if (auth.kind === 'unknown') {
        failStartup(id, new Error('unknown authentication subtype ' + auth.subtype));
        st.sock.destroy();
        return;
    }
}

function handleBackendKeyData(id: number, data: BackendKeyData): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    st.backendPid = data.pid;
    st.secretKey = data.secretKey;
    st.connection.backendPid = data.pid;
    st.connection.secretKey = data.secretKey;
}

function handleParameterStatus(id: number, payload: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    const p = decodeParameterStatus(payload);
    st.paramStatus.set(p.name, p.value);
    for (let i = 0; i < st.paramHandlers.length; i++) {
        st.paramHandlers[i](p.name, p.value);
    }
}

function handleReadyForQuery(id: number, payload: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    st.txnStatus = decodeReadyForQuery(payload);

    if (st.status === 'authenticating') {
        st.status = 'ready';
        if (st.startupGate !== null && !st.startupGate.settled) {
            st.startupGate.settled = true;
            // Local-extract pattern (Perry gotcha #5): pull the resolver
            // out of the gate object before clearing the slot, then call.
            // The current handshake-timer wrapper shape happens to wake
            // the awaiter, but the explicit local is the documented-safe
            // pattern across the rest of this file.
            const rs = st.startupGate.resolve;
            st.startupGate = null;
            rs();
        }
        if (st.hooks !== null) {
            st.hooks.ready(st.txnStatus);
        }
        sendNext(st);
        return;
    }
    if (st.sink !== null) {
        const sink = st.sink;
        st.sink = null;
        st.status = 'ready';
        sink.ready(st.txnStatus);
        return;
    }
    if (st.status === 'querying' && st.pending !== null) {
        st.status = 'ready';
        if (st.pending.error !== null) {
            const e = st.pending.error;
            const rj = st.pending.reject;
            st.pending = null;
            rj(e);
        } else {
            const minimal = st.opts.parseTypes === 'minimal';
            const qr = buildQueryResult(st.pending.fields, st.pending.rowsRaw, st.pending.commandTag, st.pending.rowCount, minimal);
            const rs = st.pending.resolve;
            st.pending = null;
            rs(qr);
        }
        sendNext(st);
    }
}

/**
 * Cache of per-shape row constructors. Key = field-name signature
 * (newline-joined); value = a `Row(values)` constructor that V8/JSC
 * sees as a stable hidden class. Built ONCE per unique result shape
 * via `new Function`, then reused across queries that return the
 * same column set. A single hot SELECT against the same table
 * returns the same shape every call → ~zero cache miss after the
 * first query.
 *
 * Generated bodies look like:
 *
 *     function Row(v) {
 *         this["id"] = v[0];
 *         this["name"] = v[1];
 *         ...
 *     }
 *
 * Bracket-notation with a string literal is V8-friendly: at parse
 * time the engine sees a known property name and lays out the
 * hidden class up front, so the assignments don't transition
 * shapes per row. JSON.stringify-ing the column name handles
 * quote / backslash escaping safely.
 */
const ROW_CTOR_CACHE = new Map<string, new (v: unknown[]) => Record<string, unknown>>();

/** True when running under Node.js or Bun. Mirror of net-socket.ts;
 *  duplicated here to keep the function pure / inline-friendly. */
function hostHasNewFunction(): boolean {
    const g = globalThis as { process?: { versions?: { node?: string } } };
    return g.process !== undefined
        && g.process.versions !== undefined
        && typeof g.process.versions.node === 'string';
}

function getRowCtor(names: string[]): (new (v: unknown[]) => Record<string, unknown>) | null {
    if (!hostHasNewFunction()) {
        return null;
    }
    const key = names.join('\n');
    const cached = ROW_CTOR_CACHE.get(key);
    if (cached !== undefined) {
        return cached;
    }
    let body = '';
    for (let i = 0; i < names.length; i++) {
        body += 'this[' + JSON.stringify(names[i]) + '] = v[' + i + '];';
    }
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-explicit-any
    const ctor = new Function('v', body) as any;
    ROW_CTOR_CACHE.set(key, ctor);
    return ctor;
}

/** Build the public `QueryResult` shape from raw accumulated rows.
 *
 *  Decoder + field metadata is hoisted out of the per-row loop:
 *  the registry lookup that picks the codec for a column happens
 *  ONCE (not once per cell). On a 10k-row × 20-column result that's
 *  20 lookups instead of 200,000, which is the bulk-decode bottleneck.
 *
 *  Each column gets a dedicated `(buf) => unknown` thunk that closes
 *  over the codec it picked. The two flavors (binary vs text) and the
 *  unknown-OID raw-text fallback are baked in at thunk-construction
 *  time so the per-cell hot path is just a function call.
 *
 *  On Node / Bun we generate a per-shape row constructor (cached) so
 *  every row instance uses the same hidden class — V8/JSC then optimises
 *  property writes and reads aggressively, ~halving build time on bulk
 *  results. Perry's AOT can't `new Function`, so it falls back to
 *  building object literals via a plain `{}` + bracket-key writes.
 */
function buildQueryResult(
    fields: FieldDescription[],
    rowsRaw: RawRow[],
    command: string,
    rowCount: number,
    minimal: boolean
): QueryResult {
    const ncols = fields.length;
    const nrows = rowsRaw.length;

    // Per-column decoder thunks + name strings, hoisted ONCE.
    const decoders: ((b: Buffer) => unknown)[] = new Array(ncols);
    const names: string[] = new Array(ncols);
    for (let j = 0; j < ncols; j++) {
        const f = fields[j];
        names[j] = f.name;
        decoders[j] = pickDecoder(f.typeOid, f.formatCode, minimal);
    }

    const RowCtor = getRowCtor(names);
    const rowsArray: unknown[][] = new Array(nrows);
    const rowsObj: Record<string, unknown>[] = new Array(nrows);
    for (let i = 0; i < nrows; i++) {
        const raw = rowsRaw[i];
        const arr: unknown[] = new Array(ncols);
        for (let j = 0; j < ncols; j++) {
            const cell = raw[j];
            arr[j] = cell === null ? null : decoders[j](cell);
        }
        rowsArray[i] = arr;
        if (RowCtor !== null) {
            rowsObj[i] = new RowCtor(arr);
        } else {
            const obj: Record<string, unknown> = {};
            for (let j = 0; j < ncols; j++) {
                obj[names[j]] = arr[j];
            }
            rowsObj[i] = obj;
        }
    }
    return {
        fields: fields,
        rows: rowsObj,
        rowsArray: rowsArray,
        rowsRaw: rowsRaw,
        command: command,
        rowCount: rowCount,
    };
}

// ─── Query lifecycle ─────────────────────────────────────────────────────────

/** Send the query now, or after the ones before it. */
function submit(st: ConnState, bytes: Buffer, pending: PendingQuery): void {
    if (st.broken || st.status === 'closed') {
        pending.reject(new Error('connection closed'));
        return;
    }
    if (st.status !== 'ready') {
        st.queue.push({ bytes: bytes, pending: pending });
        return;
    }
    st.status = 'querying';
    st.pending = pending;
    st.sock.write(bytes);
}

function sendNext(st: ConnState): void {
    if (st.status !== 'ready') {
        return;
    }
    const next = st.queue.shift();
    if (next !== undefined) {
        submit(st, next.bytes, next.pending);
    }
}

function runSimpleQuery(id: number, sql: string): Promise<QueryResult> {
    return new Promise<QueryResult>((resolve, reject) => {
        const st = CONN_STATES.get(id);
        if (st === undefined) {
            reject(new Error('connection closed'));
            return;
        }
        submit(st, writeQuery(sql), {
            resolve: resolve,
            reject: reject,
            fields: [],
            rowsRaw: [],
            commandTag: '',
            rowCount: 0,
            error: null,
            extended: false,
        });
    });
}

/**
 * Extended-protocol round trip. Sends Parse + Bind + Describe + Execute + Sync
 * in one flush; server reply sequence is:
 *   ParseComplete (1) → BindComplete (2) →
 *   (RowDescription | NoData) → DataRow* → CommandComplete → ReadyForQuery
 *
 * Parameters are encoded in text format (stable across every type in the
 * registry). Callers that need binary can set paramOids + use typed values.
 */
function runExtendedQuery(
    id: number,
    sql: string,
    params: unknown[],
    paramOids: number[]
): Promise<QueryResult> {
    return new Promise<QueryResult>((resolve, reject) => {
        const st = CONN_STATES.get(id);
        if (st === undefined) {
            reject(new Error('connection closed'));
            return;
        }
        // Encode parameters. When a caller supplies paramOids the registry
        // does it, in text format; otherwise we pass 0 ("unspecified"), let
        // Postgres infer the type, and go by the JavaScript value.
        const encoded: (Buffer | null)[] = new Array(params.length);
        const formats: number[] = new Array(params.length);
        let anyBinary = false;
        for (let i = 0; i < params.length; i++) {
            const v = params[i];
            const oid = i < paramOids.length ? paramOids[i] : 0;
            formats[i] = FORMAT_TEXT;
            if (v === null || v === undefined) {
                encoded[i] = null;
            } else if (oid === 0) {
                const p = encodeParam(v, objectToText);
                encoded[i] = p.bytes;
                if (p.binary) {
                    formats[i] = FORMAT_BINARY;
                    anyBinary = true;
                }
            } else {
                encoded[i] = encodeValue(oid, FORMAT_TEXT, v);
            }
        }

        // Unnamed statement / portal — Postgres optimizes this path.
        const flush = Buffer.concat([
            writeParse('', sql, paramOids),
            writeBind({
                portalName: '',
                stmtName: '',
                paramFormats: anyBinary ? formats : [],  // [] = all text
                paramValues: encoded,
                resultFormats: [],      // all text — predictable, supports every type
            }),
            writeDescribe('P', ''),     // describe the portal → emits RowDescription / NoData
            writeExecute('', 0),        // 0 = no row limit
            writeSync(),
        ]);
        submit(st, flush, {
            resolve: resolve,
            reject: reject,
            fields: [],
            rowsRaw: [],
            commandTag: '',
            rowCount: 0,
            error: null,
            extended: true,
        });
    });
}

function handleRowDescription(id: number, payload: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined || st.pending === null) {
        return;
    }
    st.pending.fields = decodeRowDescription(payload);
}

function handleCommandComplete(id: number, payload: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined || st.pending === null) {
        return;
    }
    const cc = decodeCommandComplete(payload);
    st.pending.commandTag = cc.tag;
    st.pending.rowCount = cc.rowCount;
}

function handleEmptyQuery(id: number): void {
    const st = CONN_STATES.get(id);
    if (st === undefined || st.pending === null) {
        return;
    }
    st.pending.commandTag = '';
    st.pending.rowCount = 0;
}

function handleErrorResponse(id: number, payload: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    const fields = decodeErrorFields(payload);
    const err: Error = st.hooks !== null
        ? st.hooks.makeError(fields, payload.length + 4)
        : new PgError(fields);
    const severity = fields.severityNonLocalized !== undefined ? fields.severityNonLocalized : fields.severity;
    if (severity === 'FATAL' || severity === 'PANIC') {
        // The server closes the connection right after this message.
        st.broken = true;
    }
    if (st.sink !== null) {
        st.sink.error(err);
        return;
    }
    if (st.pending !== null) {
        st.pending.error = err;
        // Don't reject yet — we still need to wait for ReadyForQuery, which
        // is what restores the connection to a usable state after an error.
        return;
    }
    if (st.status === 'authenticating' && st.startupGate !== null && !st.startupGate.settled) {
        st.startupGate.settled = true;
        const rj = st.startupGate.reject;
        st.startupGate = null;
        rj(err);
        return;
    }
    for (let i = 0; i < st.errorHandlers.length; i++) {
        st.errorHandlers[i](err);
    }
}

function handleNoticeResponse(id: number, payload: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    const notice = st.hooks !== null ? st.hooks.makeNotice(payload) as PgNotice : parsePgNotice(payload);
    for (let i = 0; i < st.noticeHandlers.length; i++) {
        st.noticeHandlers[i](notice);
    }
}

function handleNotification(id: number, payload: Buffer): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    const notification = decodeNotification(payload);
    for (let i = 0; i < st.notificationHandlers.length; i++) {
        st.notificationHandlers[i](notification);
    }
}

// ─── Shutdown ────────────────────────────────────────────────────────────────

function closeConnection(id: number): Promise<void> {
    return new Promise<void>((resolve) => {
        const st = CONN_STATES.get(id);
        if (st === undefined) {
            resolve();
            return;
        }
        if (st.status === 'closed') {
            resolve();
            return;
        }
        let resolved = false;
        st.sock.on('close', () => {
            if (!resolved) {
                resolved = true;
                resolve();
            }
        });
        try {
            st.sock.write(writeTerminate());
        } catch (_e) {
            // Ignore — the socket may already be half-closed.
        }
        st.sock.end();
        // Belt-and-braces timer — if 'close' never fires (unlikely), resolve
        // after a short delay so callers don't hang forever.
        setTimeout(() => {
            if (!resolved) {
                resolved = true;
                resolve();
            }
        }, 500);
    });
}

/**
 * True when `input` already has the required ConnectOptions fields set.
 * Lets `connect()` skip the env/URL merge when the caller is explicit,
 * keeping the simple-options path a pure no-op.
 */
function isFullyResolved(input: ConnectOptions | ResolveOptionsInput): boolean {
    const maybeFull = input as Partial<ConnectOptions> & {
        url?: string;
        connectionString?: string;
    };
    return (
        maybeFull.url === undefined
        && maybeFull.connectionString === undefined
        && typeof maybeFull.host === 'string'
        && typeof maybeFull.port === 'number'
        && typeof maybeFull.user === 'string'
        && typeof maybeFull.database === 'string'
    );
}

function failStartup(id: number, err: Error): void {
    const st = CONN_STATES.get(id);
    if (st === undefined) {
        return;
    }
    if (st.startupGate !== null && !st.startupGate.settled) {
        st.startupGate.settled = true;
        const rj = st.startupGate.reject;
        st.startupGate = null;
        rj(err);
    }
}
