import pg from 'pg';
import * as copy from 'pg-copy-streams';
import Cursor from 'pg-cursor';
import QueryStream from 'pg-query-stream';
import { compare } from './cases';

compare({ ...pg, Cursor: Cursor, QueryStream: QueryStream, copyFrom: copy.from, copyTo: copy.to }, process.argv[2])
    .then(() => process.exit(0), (e) => { console.log('crashed\t' + e.message); process.exit(1); });
