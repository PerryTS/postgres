// @perryts/postgres/pg — node-postgres' API on this driver. Change the
// import and the rest of the program stays as it is:
//
//   import { Pool } from 'pg';   →   import { Pool } from '@perryts/postgres/pg';
//   import pg from 'pg';         →   import pg from '@perryts/postgres/pg';

import * as pg from './api';

export * from './api';
export { pg as default };
