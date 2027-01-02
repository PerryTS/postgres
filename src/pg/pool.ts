// A node-postgres compatible Pool. The behaviour follows pg-pool
// (https://github.com/brianc/node-postgres, MIT); see client.ts.

import { EventEmitter } from 'node:events';
import { Client, ownStack, promiseAs, type QueryArrayResult, type QueryJsonResult, type QueryResult, type QueryResultRow } from './client';
import { hideKey, type PoolConfig } from './config';
import type { QueryArrayConfig, QueryJsonConfig, QueryCallback, QueryConfig } from './query';

/** A client on loan. Give it back with `release()`; `release(error)` closes it. */
export type PoolClient = Client;

type Timer = ReturnType<typeof setTimeout>;
type Release = (err?: Error | boolean) => void;
type ConnectCallback = (err: Error | undefined, client: Client | undefined, release: Release) => void;

interface IdleItem {
    client: Client;
    timer: Timer | null;
}

interface Pending {
    callback: ConnectCallback;
    timedOut: boolean;
}

export interface PoolOptions extends PoolConfig {
    max: number;
    min: number;
    maxUses: number;
    maxLifetimeSeconds: number;
    idleTimeoutMillis: number;
    allowExitOnIdle: boolean;
}

export interface PoolEvents {
    connect: [client: PoolClient];
    acquire: [client: PoolClient];
    release: [err: Error | boolean | undefined, client: PoolClient];
    remove: [client: PoolClient];
    /** An idle client lost its connection. It is already out of the pool. */
    error: [err: Error, client: PoolClient];
}

function nothing(): void {
    // The place of a callback that has nothing to do.
}

function unref(timer: Timer): void {
    const t = timer as unknown as { unref?: () => void };
    if (typeof t.unref === 'function') {
        t.unref();
    }
}

export class Pool extends EventEmitter<PoolEvents> {
    readonly options: PoolOptions;
    ending: boolean = false;
    ended: boolean = false;
    private clients: Client[] = [];
    private idle: IdleItem[] = [];
    private pending: Pending[] = [];
    private expired: Client[] = [];
    /** The 'error' listener of each client while it is idle. */
    private readonly idleListeners = new Map<Client, (err: Error) => void>();
    private endCallback: (() => void) | null = null;

    constructor(config?: PoolConfig) {
        super();
        const c: PoolConfig = config !== undefined && config !== null ? config : {};
        const options = {
            ...c,
            max: c.max || (c as { poolSize?: number }).poolSize || 10,
            min: c.min || 0,
            maxUses: c.maxUses || Infinity,
            maxLifetimeSeconds: c.maxLifetimeSeconds || 0,
            idleTimeoutMillis: c.idleTimeoutMillis === undefined ? 10000 : c.idleTimeoutMillis,
            allowExitOnIdle: c.allowExitOnIdle || false,
        };
        if (c.password !== undefined) {
            // Keep it out of console.log(pool).
            Object.defineProperty(options, 'password', {
                value: c.password, enumerable: false, configurable: true, writable: true,
            });
        }
        if (typeof c.ssl === 'object' && c.ssl !== null) {
            options.ssl = hideKey(c.ssl);
        }
        this.options = options;
    }

    private log(message: string, detail?: unknown): void {
        const log = this.options.log;
        if (log !== undefined && log !== null) {
            if (detail !== undefined) {
                log(message, detail);
            } else {
                log(message);
            }
        }
    }

    get totalCount(): number {
        return this.clients.length;
    }

    get idleCount(): number {
        return this.idle.length;
    }

    get waitingCount(): number {
        return this.pending.length;
    }

    get expiredCount(): number {
        return this.expired.length;
    }

    private isFull(): boolean {
        return this.clients.length >= this.options.max;
    }

    /** Give whoever waits longest a client, if there is one to give. */
    private pulse(): void {
        this.log('pulse queue');
        if (this.ended) {
            return;
        }
        if (this.ending) {
            const idle = this.idle.slice();
            for (let i = 0; i < idle.length; i++) {
                this.remove(idle[i].client, nothing);
            }
            if (this.clients.length === 0) {
                this.ended = true;
                const callback = this.endCallback;
                this.endCallback = null;
                if (callback !== null) {
                    callback();
                }
            }
            return;
        }
        if (this.pending.length === 0 || (this.idle.length === 0 && this.isFull())) {
            return;
        }
        const waiter = this.pending.shift() as Pending;
        const item = this.idle.pop();
        if (item === undefined) {
            this.open(waiter);
            return;
        }
        if (item.timer !== null) {
            clearTimeout(item.timer);
        }
        item.client.ref();
        this.hand(item.client, waiter, false);
    }

    /** Take a client out of the pool and close it. */
    private remove(client: Client, callback: () => void): void {
        for (let i = 0; i < this.idle.length; i++) {
            if (this.idle[i].client === client) {
                const timer = this.idle[i].timer;
                if (timer !== null) {
                    clearTimeout(timer);
                }
                this.idle.splice(i, 1);
                break;
            }
        }
        this.forget(client);
        client.end(() => {
            this.emit('remove', client);
            callback();
        });
    }

    private forget(client: Client): void {
        const at = this.clients.indexOf(client);
        if (at >= 0) {
            this.clients.splice(at, 1);
        }
        const expired = this.expired.indexOf(client);
        if (expired >= 0) {
            this.expired.splice(expired, 1);
        }
    }

    /** What to do when `client` fails while nobody uses it. */
    private idleListener(client: Client): (err: Error) => void {
        const known = this.idleListeners.get(client);
        if (known !== undefined) {
            return known;
        }
        const listener = (err: Error): void => {
            (err as Error & { client?: Client }).client = client;
            client.removeListener('error', listener);
            this.idleListeners.delete(client);
            client.on('error', nothing); // it may fail again while closing
            this.remove(client, nothing);
            this.emit('error', err, client);
        };
        this.idleListeners.set(client, listener);
        return listener;
    }

    // ─── Borrowing ───────────────────────────────────────────────────────

    /** Borrow a client, for a transaction or anything else that needs the
     *  same connection throughout. */
    connect(): Promise<PoolClient>;
    connect(callback: (err: Error | undefined, client: PoolClient | undefined, release: Release) => void): void;
    connect(callback?: ConnectCallback): Promise<PoolClient> | void {
        if (callback !== undefined) {
            this.borrow(callback);
            return;
        }
        return promiseAs(new Promise<PoolClient>((resolve, reject) => {
            this.borrow((err: Error | undefined, client: Client | undefined) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(client as Client);
                }
            });
        }).catch(ownStack), this.options.Promise);
    }

    private borrow(callback: ConnectCallback): void {
        if (this.ending) {
            callback(new Error('Cannot use a pool after calling end on the pool'), undefined, nothing);
            return;
        }
        const waiter: Pending = { callback: callback, timedOut: false };
        if (this.idle.length === 0 && !this.isFull()) {
            this.open(waiter);
            return;
        }
        const limit = this.options.connectionTimeoutMillis;
        if (limit) {
            const timer = setTimeout(() => {
                const at = this.pending.indexOf(waiter);
                if (at >= 0) {
                    this.pending.splice(at, 1);
                }
                waiter.timedOut = true;
                callback(new Error('timeout exceeded when trying to connect'), undefined, nothing);
            }, limit);
            unref(timer);
            waiter.callback = (err: Error | undefined, client: Client | undefined, release: Release): void => {
                clearTimeout(timer);
                callback(err, client, release);
            };
        }
        this.pending.push(waiter);
        if (this.idle.length > 0) {
            process.nextTick(() => { this.pulse(); });
        }
    }

    private open(waiter: Pending): void {
        const ClientClass = this.options.Client !== undefined ? this.options.Client : Client;
        const client = new ClientClass(this.options);
        this.clients.push(client);
        this.log('connecting new client');
        client.connect((err: Error | null) => {
            client.on('error', this.idleListener(client));
            if (err) {
                this.log('client failed to connect', err);
                this.forget(client);
                let reported = err;
                if (err.message === 'timeout expired') {
                    reported = new Error('Connection terminated due to connection timeout', { cause: err });
                }
                this.pulse(); // the next in line may have more luck
                if (!waiter.timedOut) {
                    waiter.callback(reported, undefined, nothing);
                }
                return;
            }
            this.log('new client connected');
            const hook = this.options.onConnect;
            if (hook === undefined) {
                this.opened(client, waiter);
                return;
            }
            Promise.resolve().then(() => hook(client)).then(
                () => { this.opened(client, waiter); },
                (hookError: Error) => {
                    this.forget(client);
                    client.end(() => {
                        this.pulse();
                        if (!waiter.timedOut) {
                            waiter.callback(hookError, undefined, nothing);
                        }
                    });
                }
            );
        });
    }

    private opened(client: Client, waiter: Pending): void {
        if (this.options.maxLifetimeSeconds !== 0) {
            const timer = setTimeout(() => {
                let idle = false;
                for (let i = 0; i < this.idle.length; i++) {
                    idle = idle || this.idle[i].client === client;
                }
                if (idle) {
                    this.remove(client, () => { this.pulse(); });
                } else if (this.clients.indexOf(client) >= 0) {
                    this.expired.push(client); // closed when it comes back
                }
            }, this.options.maxLifetimeSeconds * 1000);
            unref(timer);
            client.once('end', () => { clearTimeout(timer); });
        }
        this.hand(client, waiter, true);
    }

    private hand(client: Client, waiter: Pending, isNew: boolean): void {
        if (isNew) {
            this.emit('connect', client);
        }
        this.emit('acquire', client);
        let released = false;
        const release: Release = (err?: Error | boolean): void => {
            if (released) {
                throw new Error('Release called on client which has already been released to the pool.');
            }
            released = true;
            this.takeBack(client, err);
        };
        client.release = release;
        client.removeListener('error', this.idleListener(client));
        const verify = isNew ? this.options.verify : undefined;
        if (verify !== undefined && verify !== null) {
            verify(client, (err?: Error) => {
                if (waiter.timedOut) {
                    release(err);
                } else if (err) {
                    release(err);
                    waiter.callback(err, undefined, nothing);
                } else {
                    waiter.callback(undefined, client, release);
                }
            });
        } else if (waiter.timedOut) {
            release();
        } else {
            waiter.callback(undefined, client, release);
        }
    }

    private takeBack(client: Client, err: Error | boolean | undefined): void {
        client.on('error', this.idleListener(client));
        client._poolUseCount += 1;
        this.emit('release', err, client);
        if (client._poolUseCount >= this.options.maxUses) {
            this.log('remove expended client');
        } else if (this.expired.indexOf(client) >= 0) {
            this.log('remove expired client');
        }
        if (err || this.ending || !client._queryable || client._ending
            || client._poolUseCount >= this.options.maxUses || this.expired.indexOf(client) >= 0) {
            this.remove(client, () => { this.pulse(); });
            return;
        }
        let timer: Timer | null = null;
        if (this.options.idleTimeoutMillis && this.clients.length > this.options.min) {
            timer = setTimeout(() => {
                if (this.clients.length > this.options.min) {
                    this.log('remove idle client');
                    this.remove(client, () => { this.pulse(); });
                }
            }, this.options.idleTimeoutMillis);
            if (this.options.allowExitOnIdle) {
                unref(timer);
            }
        }
        if (this.options.allowExitOnIdle) {
            client.unref();
        }
        this.idle.push({ client: client, timer: timer });
        this.pulse();
    }

    // ─── Queries ─────────────────────────────────────────────────────────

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
    query(text: any, values?: any, callback?: any): any {
        if (typeof text === 'function') {
            const err = new Error('Passing a function as the first parameter to pool.query is not supported');
            setImmediate(() => { text(err); });
            return undefined;
        }
        let done: QueryCallback | undefined = callback;
        let params = values;
        if (typeof values === 'function') {
            done = values as QueryCallback;
            params = undefined;
        }
        if (done !== undefined) {
            this.runQuery(text, params, done);
            return undefined;
        }
        return promiseAs(new Promise((resolve, reject) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            this.runQuery(text, params, (err: any, result: any) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(result);
                }
            });
        }).catch(ownStack), this.options.Promise);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private runQuery(text: any, values: any, callback: QueryCallback): void {
        this.borrow((connectError: Error | undefined, borrowed: Client | undefined) => {
            if (connectError) {
                callback(connectError, undefined);
                return;
            }
            const client = borrowed as Client;
            let finished = false;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const finish = (err: any, result: any): void => {
                this.log('query dispatched');
                if (finished) {
                    return;
                }
                finished = true;
                client.removeListener('error', onError);
                // As in pg, a client whose query failed is not used again.
                client.release(err ? err : undefined);
                callback(err ? err : undefined, result);
            };
            const onError = (err: Error): void => { finish(err, undefined); };
            client.once('error', onError);
            this.log('dispatching query');
            try {
                client.query(text, values, finish);
            } catch (e) {
                finish(e, undefined);
            }
        });
    }

    // ─── Ending ──────────────────────────────────────────────────────────

    /** Close every client. Those on loan close when they are released. */
    end(): Promise<void>;
    end(callback: (err?: Error) => void): void;
    end(callback?: (err?: Error) => void): Promise<void> | void {
        this.log('ending');
        if (this.ending) {
            const err = new Error('Called end on pool more than once');
            if (callback === undefined) {
                return Promise.reject(err);
            }
            callback(err);
            return;
        }
        this.ending = true;
        if (callback === undefined) {
            return promiseAs(new Promise<void>((resolve) => {
                this.endCallback = resolve;
                this.pulse();
            }), this.options.Promise);
        }
        this.endCallback = callback;
        this.pulse();
    }
}
