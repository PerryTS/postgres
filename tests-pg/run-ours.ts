import pg from '../src/pg/index';
import { from, to } from '../src/pg/copy-streams';
import Cursor from '../src/pg/cursor';
import QueryStream from '../src/pg/query-stream';
import { compare } from './cases';

compare({ ...pg, Cursor: Cursor, QueryStream: QueryStream, copyFrom: from, copyTo: to }, process.argv[2])
    .then(() => process.exit(0), (e) => { console.log('crashed\t' + e.message); process.exit(1); });
