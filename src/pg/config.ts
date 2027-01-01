// Client settings the way node-postgres reads them: the connection string
// wins over fields, then PG* environment variables, then `defaults`.

import { readFileSync } from 'node:fs';
import type { ConnectOptions } from '../connection';
import type { CustomTypesConfig } from './types';
import type { Client } from './client';

/** `ssl` settings: `rejectUnauthorized` and anything else for `tls.connect`. */
export interface SslConfig {
    rejectUnauthorized?: boolean;
    ca?: string | Buffer | (string | Buffer)[];
    cert?: string | Buffer;
    key?: string | Buffer;
    servername?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [option: string]: any;
}

export interface ClientConfig {
    user?: string;
    database?: string;
    password?: string | (() => string | Promise<string>);
    port?: number;
    host?: string;
    connectionString?: string;
    keepAlive?: boolean;
    keepAliveInitialDelayMillis?: number;
    /** Milliseconds, or false for no limit. */
    statement_timeout?: false | number;
    lock_timeout?: false | number;
    idle_in_transaction_session_timeout?: false | number;
    /** Client-side limit for each query, in milliseconds. */
    query_timeout?: number | false;
    connectionTimeoutMillis?: number;
    application_name?: string;
    fallback_application_name?: string;
    options?: string;
    ssl?: boolean | SslConfig | 'no-verify' | 'true';
    client_encoding?: string;
    /** `'direct'` starts TLS at once; PostgreSQL 17 or newer. */
    sslnegotiation?: 'postgres' | 'direct';
    types?: CustomTypesConfig;
    /** Accepted as in pg. Queries still go out one at a time. */
    pipeline?: boolean;
    /** The class of the promises `connect`, `query` and `end` return. */
    Promise?: PromiseConstructorLike;
}

export interface PoolConfig extends ClientConfig {
    max?: number;
    min?: number;
    idleTimeoutMillis?: number;
    maxUses?: number;
    maxLifetimeSeconds?: number;
    allowExitOnIdle?: boolean;
    onConnect?: (client: Client) => void | Promise<void>;
    /** Called with each new client before its first use; an error drops it. */
    verify?: (client: Client, callback: (err?: Error) => void) => void;
    log?: (...messages: unknown[]) => void;
    Client?: new (config?: ClientConfig) => Client;
}

export interface Defaults {
    host: string;
    port: number;
    user: string | undefined;
    database: string | undefined;
    password: string | null;
    ssl: boolean | SslConfig;
    options: string | undefined;
    application_name: string | undefined;
    fallback_application_name: string | undefined;
    statement_timeout: false | number;
    lock_timeout: false | number;
    idle_in_transaction_session_timeout: false | number;
    query_timeout: false | number;
    sslnegotiation: 'postgres' | 'direct' | undefined;
    /** Here so that programs can read them; changing them has no effect, as in pg. */
    connectionString: string | undefined;
    rows: number;
    max: number;
    idleTimeoutMillis: number;
    binary: boolean;
    client_encoding: string;
    parseInputDatesAsUTC: boolean;
    connect_timeout: number;
    keepalives: number;
    keepalives_idle: number;
    /** Set to true for int8 as number, false for text. */
    parseInt8?: boolean;
}

function environment(name: string): string | undefined {
    const v = process.env[name];
    return v === undefined || v === '' ? undefined : v;
}

/** Fallbacks for every client. */
export const defaults: Defaults = {
    host: 'localhost',
    port: 5432,
    user: environment(process.platform === 'win32' ? 'USERNAME' : 'USER'),
    database: undefined,
    password: null,
    ssl: false,
    options: undefined,
    application_name: undefined,
    fallback_application_name: undefined,
    statement_timeout: false,
    lock_timeout: false,
    idle_in_transaction_session_timeout: false,
    query_timeout: false,
    sslnegotiation: undefined,
    connectionString: undefined,
    rows: 0,
    max: 10,
    idleTimeoutMillis: 30000,
    binary: false,
    client_encoding: '',
    parseInputDatesAsUTC: false,
    connect_timeout: 0,
    keepalives: 1,
    keepalives_idle: 0,
};

/** A copy whose `key` does not show in console.log. */
export function hideKey(ssl: SslConfig): SslConfig {
    const copy: SslConfig = { ...ssl };
    if (ssl.key !== undefined) {
        Object.defineProperty(copy, 'key', { value: ssl.key, enumerable: false, configurable: true, writable: true });
    }
    return copy;
}

type Settings = Record<string, unknown>;

/** Everything a connection string can say, by the names of ClientConfig. */
export function parseConnectionString(text: string): Settings {
    const out: Settings = {};
    if (text.charAt(0) === '/') {
        // `/socket/directory database`
        const bits = text.split(' ');
        out.host = bits[0];
        out.database = bits[1];
        return out;
    }
    let url: URL;
    let noHost = false;
    const spaced = text.split(' ').join('%20');
    try {
        try {
            url = new URL(spaced, 'postgres://base');
        } catch (_e) {
            // `postgres://user@/db?host=/socket/directory`
            url = new URL(spaced.replace('@/', '@no-host/'), 'postgres://base');
            noHost = true;
        }
    } catch (_e) {
        // The URL parser quotes its input, which may hold a password.
        throw new TypeError('Invalid URL');
    }
    url.searchParams.forEach((value: string, key: string) => {
        out[key] = value;
    });
    if (!out.user) out.user = decodeURIComponent(url.username);
    if (!out.password) out.password = decodeURIComponent(url.password);
    if (!out.host) {
        let host = noHost ? '' : url.hostname;
        if (host.charAt(0) === '[') {
            host = host.substring(1, host.length - 1);
        }
        out.host = decodeURIComponent(host);
    }
    if (!out.port) out.port = url.port;
    const path = url.pathname.substring(1);
    out.database = path !== '' ? decodeURIComponent(path) : null;
    out.ssl = sslFromUrl(out);
    if (out.ssl === undefined) {
        delete out.ssl;
    }
    return out;
}

function readFile(path: unknown): string {
    return readFileSync(String(path), 'utf8');
}

/** pg reads `require`, `prefer` and `verify-ca` as `verify-full`, unless
 *  `uselibpqcompat=true`. */
function sslFromUrl(s: Settings): boolean | SslConfig | undefined {
    const mode = s.sslmode;
    if (mode === undefined && !s.sslcert && !s.sslkey && !s.sslrootcert) {
        if (s.ssl === 'true' || s.ssl === '1') return true;
        if (s.ssl === 'false' || s.ssl === '0') return false;
        if (s.ssl === 'no-verify') return { rejectUnauthorized: false };
        return s.ssl === undefined ? undefined : true;
    }
    if (mode === 'disable') {
        return false;
    }
    const ssl: SslConfig = {};
    if (s.sslcert) ssl.cert = readFile(s.sslcert);
    if (s.sslkey) ssl.key = readFile(s.sslkey);
    if (s.sslrootcert) ssl.ca = readFile(s.sslrootcert);
    if (mode === 'no-verify') {
        ssl.rejectUnauthorized = false;
    } else if (s.uselibpqcompat === 'true') {
        if (mode === 'prefer' || (mode === 'require' && !s.sslrootcert)) {
            ssl.rejectUnauthorized = false;
        } else if (mode === 'verify-ca' && !s.sslrootcert) {
            throw new Error('sslmode=verify-ca with uselibpqcompat needs sslrootcert; use sslmode=verify-full');
        } else if (mode === 'require' || mode === 'verify-ca') {
            // The chain is checked, the host name is not.
            ssl.checkServerIdentity = (): undefined => undefined;
        }
    }
    return ssl;
}

function sslFromEnvironment(): boolean | SslConfig {
    const mode = environment('PGSSLMODE');
    if (mode === 'disable') return false;
    if (mode === 'prefer' || mode === 'require' || mode === 'verify-ca' || mode === 'verify-full') return true;
    if (mode === 'no-verify') return { rejectUnauthorized: false };
    return defaults.ssl;
}

export interface ResolvedConfig {
    user: string | undefined;
    database: string | undefined;
    host: string;
    port: number;
    password: string | (() => string | Promise<string>) | null;
    ssl: boolean | SslConfig;
    directTls: boolean;
    applicationName: string | undefined;
    options: string | undefined;
    startupParams: Record<string, string>;
    queryTimeout: number;
    keepAlive: boolean | number;
}

/** Settings that would change what a query does or how it is protected:
 *  better an error than to ignore them. */
const UNSUPPORTED = ['binary', 'stream', 'replication', 'enableChannelBinding', 'connection'];

function milliseconds(v: unknown): number {
    const n = parseInt(String(v), 10);
    return v && n > 0 ? n : 0;
}

export function resolveConfig(input: string | ClientConfig | undefined): ResolvedConfig {
    let c: Settings = typeof input === 'string'
        ? parseConnectionString(input)
        : input !== undefined && input !== null ? input as Settings : {};
    if (c.connectionString) {
        c = { ...c, ...parseConnectionString(String(c.connectionString)) };
    }
    for (let i = 0; i < UNSUPPORTED.length; i++) {
        if (c[UNSUPPORTED[i]]) {
            throw new Error('@perryts/postgres/pg does not support the option ' + UNSUPPORTED[i]);
        }
    }
    const encoding = c.client_encoding ? String(c.client_encoding).toLowerCase().split('-').join('') : 'utf8';
    if (encoding !== 'utf8' && encoding !== 'unicode' && encoding !== 'auto') {
        throw new Error('@perryts/postgres/pg supports only client_encoding UTF8');
    }

    let ssl = c.ssl === undefined ? sslFromEnvironment() : c.ssl as boolean | string | SslConfig;
    if (ssl === 'true') {
        ssl = true;
    } else if (ssl === 'no-verify') {
        ssl = { rejectUnauthorized: false };
    }

    const negotiation = c.sslnegotiation || environment('PGSSLNEGOTIATION') || defaults.sslnegotiation;
    if (negotiation !== undefined && negotiation !== 'postgres' && negotiation !== 'direct') {
        throw new Error('Invalid sslnegotiation value: "' + String(negotiation) + '". Valid values are "postgres" and "direct".');
    }
    if (negotiation === 'direct' && !ssl) {
        throw new Error('sslnegotiation=direct requires SSL to be enabled');
    }

    const startupParams: Record<string, string> = {};
    const statementTimeout = milliseconds(c.statement_timeout || defaults.statement_timeout);
    const lockTimeout = milliseconds(c.lock_timeout || defaults.lock_timeout);
    const idleTimeout = milliseconds(c.idle_in_transaction_session_timeout
        || defaults.idle_in_transaction_session_timeout);
    if (statementTimeout > 0) startupParams.statement_timeout = String(statementTimeout);
    if (lockTimeout > 0) startupParams.lock_timeout = String(lockTimeout);
    if (idleTimeout > 0) startupParams.idle_in_transaction_session_timeout = String(idleTimeout);

    const user = (c.user || environment('PGUSER') || defaults.user) as string | undefined;
    return {
        user: user,
        database: (c.database || environment('PGDATABASE') || defaults.database || user) as string | undefined,
        host: String(c.host || environment('PGHOST') || defaults.host),
        port: parseInt(String(c.port || environment('PGPORT') || defaults.port), 10),
        password: (c.password || environment('PGPASSWORD') || defaults.password) as ResolvedConfig['password'],
        ssl: ssl ? ssl as true | SslConfig : false,
        directTls: negotiation === 'direct',
        applicationName: (c.application_name || environment('PGAPPNAME') || defaults.application_name
            || c.fallback_application_name || defaults.fallback_application_name || undefined) as string | undefined,
        options: (c.options || environment('PGOPTIONS') || defaults.options) as string | undefined,
        startupParams: startupParams,
        queryTimeout: milliseconds(c.query_timeout || defaults.query_timeout),
        keepAlive: c.keepAlive ? milliseconds(c.keepAliveInitialDelayMillis) || true : false,
    };
}

export function toConnectOptions(c: ResolvedConfig, password: string | undefined): ConnectOptions {
    let ssl: ConnectOptions['ssl'] = undefined;
    if (c.ssl === true) {
        ssl = { mode: 'verify-full' };
    } else if (c.ssl !== false) {
        const tls: Record<string, unknown> = {};
        const names = Object.keys(c.ssl);
        for (let i = 0; i < names.length; i++) {
            if (names[i] !== 'rejectUnauthorized') {
                tls[names[i]] = c.ssl[names[i]];
            }
        }
        if (c.ssl.key !== undefined) {
            tls.key = c.ssl.key; // may be hidden
        }
        ssl = { mode: c.ssl.rejectUnauthorized === false ? 'require' : 'verify-full', tls: tls };
    }
    if (c.directTls && ssl !== undefined) {
        ssl.direct = true;
        ssl.tls = { ...ssl.tls, ALPNProtocols: ['postgresql'] };
    }
    return {
        host: c.host,
        port: c.port,
        user: c.user !== undefined ? c.user : '',
        database: c.database !== undefined ? c.database : '',
        password: password,
        applicationName: c.applicationName,
        options: c.options,
        startupParams: c.startupParams,
        connectTimeoutMs: 0, // the client keeps its own time
        ssl: ssl,
        keepAlive: c.keepAlive,
    };
}
