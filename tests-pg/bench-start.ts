// A program that asks one thing and ends; runtimes.mjs measures how long it lives and its memory.
import pg from '../src/pg/index';
import { databaseUrl } from './env';

async function main(): Promise<void> {
    const client = new pg.Client(databaseUrl());
    await client.connect();
    const answer = (await client.query('select 1 as x')).rows[0].x;
    await client.end();
    console.log('answer ' + answer);
}
main().then(() => process.exit(0), (e) => { console.log('crashed ' + e.message); process.exit(1); });
