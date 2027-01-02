// The main entry, with the queries of bench/workloads.ts; the same on pg is bench-main-pg.ts.
import { connect } from '../src/index';
import { wide } from './bench';
import { databaseUrl } from './env';

async function main(): Promise<void> {
    const conn = await connect(databaseUrl());
    await wide((sql, params) => conn.query(sql, params));
    await conn.close();
}
main().then(() => process.exit(0), (e) => { console.log('crashed\t' + e.message); process.exit(1); });
