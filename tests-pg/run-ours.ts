import pg from '../src/pg/index';
import { compare } from './cases';

compare(pg, process.argv[2]).then(() => process.exit(0), (e) => { console.log('crashed\t' + e.message); process.exit(1); });
