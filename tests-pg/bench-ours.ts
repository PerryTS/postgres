import pg from '../src/pg/index';
import { bench } from './bench';

bench(pg).then(() => process.exit(0), (e) => { console.log('crashed\t' + e.message); process.exit(1); });
