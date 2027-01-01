// Query objects of other packages: those with a `submit()` method, such as
// the original pg-cursor, pg-query-stream and pg-copy-streams, which Knex and
// TypeORM load by themselves. They send their messages through the
// connection of pg and hear from it; PgConnection is that connection here.

import { EventEmitter } from 'node:events';
import type { TxnStatus } from '../protocol/decoder';
import { decodeDataRow, decodeRowDescription } from '../protocol/decoder';
import {
    writeBind,
    writeClose,
    writeCopyFail,
    writeDescribe,
    writeExecute,
    writeFlush,
    writeParse,
    writeQuery,
    writeSync,
} from '../protocol/writer';
import type { Link, Operation, QueryCallback } from './query';
import type { FieldDef } from './result';
import type { CustomTypesConfig } from './types';
import { putCopyHeader } from './wire';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A query object that sends its messages itself. */
export interface Submittable {
    submit(connection: any): any;
}

/** What pg calls on such an object; each may be absent. */
interface Handlers extends Submittable {
    text?: string;
    name?: string;
    callback?: QueryCallback;
    query_timeout?: number;
    _result?: { _types?: unknown };
    handleRowDescription?(message: unknown, connection: PgConnection): void;
    handleDataRow?(message: unknown, connection: PgConnection): void;
    handleCommandComplete?(message: unknown, connection: PgConnection): void;
    handlePortalSuspended?(connection: PgConnection): void;
    handleEmptyQuery?(connection: PgConnection): void;
    handleCopyInResponse?(connection: PgConnection): void;
    handleCopyData?(message: unknown, connection: PgConnection): void;
    handleReadyForQuery?(connection: PgConnection): void;
    handleError?(err: unknown, connection: PgConnection): void;
}

/** What the connection needs from its client. */
export interface Wire {
    send(bytes: Buffer): boolean;
    socket(): any;
    goodbye(): void;
    isEnding(): boolean;
}

/** `client.connection`: the methods and events of pg's own that query
 *  objects use. Messages can be sent while such an object runs. */
export class PgConnection extends EventEmitter {
    parsedStatements: Record<string, string> = {};
    submittedNamedStatements: Record<string, string> = {};
    private readonly wire: Wire;
    /** While `submit()` runs, its messages are collected. */
    private collected: Buffer[] | null = null;

    constructor(wire: Wire) {
        super();
        this.wire = wire;
    }

    get stream(): any {
        return this.wire.socket();
    }

    get _ending(): boolean {
        return this.wire.isEnding();
    }

    /** @internal */
    collect(submit: () => void): Buffer {
        const parts: Buffer[] = [];
        this.collected = parts;
        try {
            submit();
        } finally {
            this.collected = null;
        }
        return Buffer.concat(parts);
    }

    private put(bytes: Buffer): boolean {
        if (this.collected !== null) {
            this.collected.push(bytes);
            return true;
        }
        return this.wire.send(bytes);
    }

    query(text: string): void {
        this.put(writeQuery(text));
    }

    parse(q: { text: string; name?: string; types?: unknown }): void {
        this.put(writeParse(q.name ? q.name : '', q.text ? q.text : '', Array.isArray(q.types) ? q.types as number[] : []));
    }

    bind(b: {
        portal?: string;
        statement?: string;
        values?: unknown[] | null;
        binary?: boolean;
        valueMapper?: (value: unknown, index: number) => unknown;
    }): void {
        const given = b.values ? b.values : [];
        const values: (Buffer | null)[] = [];
        const formats: (0 | 1)[] = [];
        for (let i = 0; i < given.length; i++) {
            const v = b.valueMapper ? b.valueMapper(given[i], i) : given[i];
            const bytes = v === null || v === undefined ? null : Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
            values.push(bytes);
            formats.push(Buffer.isBuffer(v) ? 1 : 0);
        }
        this.put(writeBind({
            portalName: b.portal ? b.portal : '',
            stmtName: b.statement ? b.statement : '',
            paramFormats: formats,
            paramValues: values,
            resultFormats: [b.binary ? 1 : 0],
        }));
    }

    describe(d: { type: 'S' | 'P'; name?: string }): void {
        this.put(writeDescribe(d.type, d.name ? d.name : ''));
    }

    execute(e?: { portal?: string; rows?: number }): void {
        this.put(writeExecute(e !== undefined && e.portal ? e.portal : '', e !== undefined && e.rows ? e.rows : 0));
    }

    close(c: { type: 'S' | 'P'; name?: string }): void {
        this.put(writeClose(c.type, c.name ? c.name : ''));
    }

    flush(): void {
        this.put(writeFlush());
    }

    sync(): void {
        this.put(writeSync());
    }

    sendCopyFromChunk(chunk: Buffer): void {
        const out = Buffer.allocUnsafe(5 + chunk.length);
        putCopyHeader(out, 0, chunk.length);
        chunk.copy(out, 5);
        this.put(out);
    }

    endCopyFrom(): void {
        this.put(Buffer.from([0x63, 0, 0, 0, 4])); // 'c' CopyDone
    }

    sendCopyFail(reason: string): void {
        this.put(writeCopyFail(reason));
    }

    /** Close the connection without telling the client. */
    end(): void {
        this.wire.goodbye();
    }
}

/** Runs a query object of another package in its turn. */
export class Submitted implements Operation {
    readonly name: string | undefined;
    readonly queryTimeout: number;
    readonly extended: boolean = false;
    private readonly source: Handlers;
    private readonly link: Link;
    private readonly connection: PgConnection;
    private readonly types: CustomTypesConfig;
    /** It heard of an error; as in pg, it hears no more. */
    private failed: boolean = false;

    constructor(source: Submittable, link: Link, connection: PgConnection, types: CustomTypesConfig) {
        this.source = source as Handlers;
        this.link = link;
        this.connection = connection;
        this.types = types;
        this.name = this.source.name ? this.source.name : undefined;
        this.queryTimeout = this.source.query_timeout ? Number(this.source.query_timeout) : 0;
        const result = this.source._result;
        if (result !== undefined && result !== null && !result._types) {
            result._types = types;
        }
    }

    // The object calls its own callback; the time limit puts itself before it.
    get callback(): QueryCallback {
        const callback = this.source.callback;
        return typeof callback === 'function' ? (err, result) => { callback.call(this.source, err, result); } : () => {};
    }

    set callback(callback: QueryCallback) {
        this.source.callback = callback;
    }

    prepare(known: string | undefined): Buffer {
        if (this.name !== undefined && known !== undefined) {
            this.connection.parsedStatements[this.name] = known;
        }
        return this.connection.collect(() => {
            const refused = this.source.submit(this.connection);
            if (refused) {
                throw refused;
            }
        });
    }

    fail(err: unknown): void {
        if (this.failed) {
            return;
        }
        this.failed = true;
        if (typeof this.source.handleError === 'function') {
            this.source.handleError(err, this.connection);
        }
    }

    /** As in pg: the callback first, and the object without it. */
    timedOut(err: Error): void {
        const callback = this.callback;
        callback(err, undefined);
        this.source.callback = () => {};
        process.nextTick(() => { this.fail(err); });
    }

    parsed(): void {
        if (this.name !== undefined) {
            const text = typeof this.source.text === 'string' ? this.source.text : '';
            this.connection.parsedStatements[this.name] = text;
            delete this.connection.submittedNamedStatements[this.name];
            this.link.statementParsed(this.name, text);
        }
        this.connection.emit('parseComplete', { name: 'parseComplete', length: 5 });
    }

    fields(payload: Buffer): void {
        const described = decodeRowDescription(payload);
        const fields: FieldDef[] = [];
        for (let i = 0; i < described.length; i++) {
            const d = described[i];
            fields.push({
                name: d.name,
                tableID: d.tableOid >>> 0,
                columnID: d.columnAttrNum,
                dataTypeID: d.typeOid >>> 0,
                dataTypeSize: d.typeSize,
                dataTypeModifier: d.typeModifier,
                format: d.formatCode === 1 ? 'binary' : 'text',
            });
        }
        const message = { name: 'rowDescription', length: payload.length + 4, fieldCount: fields.length, fields: fields };
        if (!this.failed && typeof this.source.handleRowDescription === 'function') {
            this.source.handleRowDescription(message, this.connection);
        }
        this.connection.emit('rowDescription', message);
    }

    row(buf: Buffer, _bytes: Uint8Array, start: number, end: number): void {
        if (this.failed || typeof this.source.handleDataRow !== 'function') {
            return;
        }
        const raw = decodeDataRow(buf.subarray(start, end));
        const texts: (string | null)[] = [];
        for (let i = 0; i < raw.length; i++) {
            const cell = raw[i];
            texts.push(cell === null ? null : cell.toString('utf8'));
        }
        this.source.handleDataRow({ name: 'dataRow', length: end - start + 4, fieldCount: texts.length, fields: texts }, this.connection);
    }

    complete(tag: string): void {
        const message = { name: 'commandComplete', length: tag.length + 5, text: tag };
        if (!this.failed && typeof this.source.handleCommandComplete === 'function') {
            this.source.handleCommandComplete(message, this.connection);
        }
        this.connection.emit('commandComplete', message);
    }

    noData(): void {
        this.connection.emit('noData', { name: 'noData', length: 5 });
    }

    suspended(): void {
        if (!this.failed && typeof this.source.handlePortalSuspended === 'function') {
            this.source.handlePortalSuspended(this.connection);
        }
    }

    emptyQuery(): void {
        if (!this.failed && typeof this.source.handleEmptyQuery === 'function') {
            this.source.handleEmptyQuery(this.connection);
        }
    }

    copyIn(): void {
        if (!this.failed && typeof this.source.handleCopyInResponse === 'function') {
            this.source.handleCopyInResponse(this.connection);
        } else {
            this.connection.sendCopyFail('No source stream defined');
        }
        this.connection.emit('copyInResponse', { name: 'copyInResponse' });
    }

    copyData(buf: Buffer, start: number, end: number): void {
        if (!this.failed && typeof this.source.handleCopyData === 'function') {
            this.source.handleCopyData({ name: 'copyData', length: end - start + 4, chunk: buf.subarray(start, end) }, this.connection);
        }
    }

    error(err: Error): void {
        if (this.name !== undefined) {
            delete this.connection.submittedNamedStatements[this.name];
        }
        this.link.queryRejected(this);
        this.fail(err);
        this.connection.emit('errorMessage', err);
    }

    ready(status: TxnStatus): void {
        this.link.queryDone(status);
        if (!this.failed && typeof this.source.handleReadyForQuery === 'function') {
            this.source.handleReadyForQuery(this.connection);
        }
        this.connection.emit('readyForQuery', {
            name: 'readyForQuery', length: 5, status: status === 'idle' ? 'I' : status === 'in-transaction' ? 'T' : 'E',
        });
    }
}
