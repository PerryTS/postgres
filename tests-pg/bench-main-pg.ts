import pg from 'pg';
import { wide } from './bench';
import { databaseUrl } from './env';

async function main(): Promise<void> {
    const client = new pg.Client(databaseUrl());
    await client.connect();
    await wide((sql, params) => client.query(sql, params));
    await client.end();
}
main().then(() => process.exit(0), (e) => { console.log('crashed\t' + e.message); process.exit(1); });
