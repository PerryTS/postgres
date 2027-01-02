// Errors and notices in node-postgres' shape: the server's message alone in
// `message`, every other field under pg's name for it.

import { decodeErrorFields, type PgErrorFields } from '../error';

/** What the server reported about a failed query. */
export class DatabaseError extends Error {
    /** Size of the server's message in bytes. */
    readonly length: number;
    severity: string | undefined;
    code: string | undefined;
    detail: string | undefined;
    hint: string | undefined;
    position: string | undefined;
    internalPosition: string | undefined;
    internalQuery: string | undefined;
    where: string | undefined;
    schema: string | undefined;
    table: string | undefined;
    column: string | undefined;
    dataType: string | undefined;
    constraint: string | undefined;
    file: string | undefined;
    line: string | undefined;
    routine: string | undefined;

    constructor(message: string, length: number, name: string) {
        super(message);
        this.length = length;
        this.name = name;
    }
}

export function databaseError(f: PgErrorFields, length: number): DatabaseError {
    const e = new DatabaseError(f.message !== undefined ? f.message : 'Postgres error', length, 'error');
    copyFields(e, f);
    return e;
}

export interface NoticeMessage {
    name: 'notice';
    length: number;
    message: string | undefined;
    severity: string | undefined;
    code: string | undefined;
    detail: string | undefined;
    hint: string | undefined;
    position: string | undefined;
    internalPosition: string | undefined;
    internalQuery: string | undefined;
    where: string | undefined;
    schema: string | undefined;
    table: string | undefined;
    column: string | undefined;
    dataType: string | undefined;
    constraint: string | undefined;
    file: string | undefined;
    line: string | undefined;
    routine: string | undefined;
}

export function noticeMessage(payload: Buffer): NoticeMessage {
    const f = decodeErrorFields(payload);
    const n = { name: 'notice', length: payload.length + 4, message: f.message } as NoticeMessage;
    copyFields(n, f);
    return n;
}

function copyFields(to: DatabaseError | NoticeMessage, f: PgErrorFields): void {
    to.severity = f.severity;
    to.code = f.code;
    to.detail = f.detail;
    to.hint = f.hint;
    to.position = f.position;
    to.internalPosition = f.internalPosition;
    to.internalQuery = f.internalQuery;
    to.where = f.where;
    to.schema = f.schema;
    to.table = f.table;
    to.column = f.column;
    to.dataType = f.dataType;
    to.constraint = f.constraint;
    to.file = f.file;
    to.line = f.line;
    to.routine = f.routine;
}
