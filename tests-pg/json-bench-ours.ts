import pg from '../src/pg/index';
import { jsonBench } from './json-bench';

jsonBench(pg).then(() => process.exit(0), (e) => { console.log('crashed\t' + e.message); process.exit(1); });
