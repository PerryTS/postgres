// What `import ... from '@perryts/postgres/pg'` offers.

import { defaults } from './config';
import * as registry from './types';
import type { TypeFormat, TypeParser } from './types';
import { escapeIdentifier, escapeLiteral, prepareValue } from './utils';

export { Client } from './client';
export type {
    ClientEvents,
    Notification,
    QueryArrayResult,
    QueryJsonResult,
    QueryResult,
    QueryResultBase,
    QueryResultRow,
} from './client';
export { Client as ClientBase } from './client';
export { defaults } from './config';
export type { ClientConfig, Defaults, PoolConfig, SslConfig } from './config';
export { DatabaseError } from './errors';
export type { NoticeMessage } from './errors';
export { Query } from './event-query';
export type { QueryEvents } from './event-query';
export { Pool } from './pool';
export type { PoolClient, PoolEvents, PoolOptions } from './pool';
export type { QueryArrayConfig, QueryConfig, QueryJsonConfig } from './query';
export { Result } from './result';
export type { Submittable } from './submit';
export type { FieldDef } from './result';
export { TypeOverrides } from './types';
export type { CustomTypesConfig, TypeFormat, TypeParser } from './types';
export { escapeIdentifier, escapeLiteral };

// `defaults.parseInt8 = true`, as in pg.
Object.defineProperty(defaults, 'parseInt8', {
    enumerable: true,
    configurable: true,
    get: (): undefined => undefined,
    set: (on: boolean): void => {
        registry.setTypeParser(20, 'text', on ? registry.getTypeParser(23) : registry.parseBigInteger);
        registry.setTypeParser(1016, 'text', on ? registry.getTypeParser(1007) : bigIntegers);
    },
});
const bigIntegers = registry.getTypeParser(1016);

/** Parsers for every client; see `Client.setTypeParser` for just one. */
export const types = {
    getTypeParser: (oid: number, format?: TypeFormat): TypeParser => registry.getTypeParser(oid, format),
    setTypeParser: (oid: number, format: TypeFormat | TypeParser, parser?: TypeParser): void => {
        registry.setTypeParser(oid, format, parser);
    },
    arrayParser: registry.arrayParser,
    builtins: registry.builtins,
};

export const utils = {
    prepareValue: (value: unknown): string | Buffer | null => prepareValue(value),
    escapeIdentifier: escapeIdentifier,
    escapeLiteral: escapeLiteral,
};
