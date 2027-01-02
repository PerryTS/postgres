// @perryts/postgres/pg — node-postgres' API on this driver. Change the
// import and the rest of the program stays as it is:
//
//   import { Pool } from 'pg';   →   import { Pool } from '@perryts/postgres/pg';
//   import pg from 'pg';         →   import pg from '@perryts/postgres/pg';

import * as pg from './api';

// The classes by way of the namespace, not `export *`: that way they are
// complete for every way of loading this entry, `import()` included.
export const Pool: typeof pg.Pool = pg.Pool;
export type Pool = pg.Pool;
export const Client: typeof pg.Client = pg.Client;
export type Client = pg.Client;
export const ClientBase: typeof pg.Client = pg.Client;
export type ClientBase = pg.Client;
export const Query: typeof pg.Query = pg.Query;
export type Query = pg.Query;
export {
    DatabaseError,
    Result,
    TypeOverrides,
    defaults,
    escapeIdentifier,
    escapeLiteral,
    types,
    utils,
} from './api';
export type * from './api';
export { pg as default };
