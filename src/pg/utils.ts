// Parameter conversion and quoting, as node-postgres does them.

import { prepareWith } from '../types/params';

/** Objects are JSON, unless they say how to be sent (`toPostgres`). */
function objectToText(v: object): unknown {
    const o = v as { toPostgres?: (prepare: (v: unknown) => unknown) => unknown };
    if (typeof o.toPostgres === 'function') {
        return o.toPostgres(prepareValue);
    }
    return JSON.stringify(v);
}

/** A JavaScript value as the text (or bytes) Postgres receives. */
export function prepareValue(v: unknown): string | Buffer | null {
    if (typeof v === 'string') {
        return v;
    }
    return prepareWith(v, objectToText);
}

/** Quote a table or column name. */
export function escapeIdentifier(str: string): string {
    return '"' + str.split('"').join('""') + '"';
}

/** Quote a string value. Prefer parameters. */
export function escapeLiteral(str: string): string {
    if (typeof str !== 'string') {
        return "''";
    }
    const quoted = "'" + str.split("'").join("''").split('\\').join('\\\\') + "'";
    return str.indexOf('\\') >= 0 ? ' E' + quoted : quoted;
}
