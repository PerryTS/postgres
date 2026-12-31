// @perryts/postgres/pg-query-stream — the API of the `pg-query-stream`
// package: the rows of a query as a readable stream, read in batches.

import { Readable } from 'node:stream';
import { Cursor, type CursorConfig } from './cursor';
import type { Link, Operation, OperationSource } from './query';
import { tidyOnClose } from './tidy';
import type { CustomTypesConfig } from './types';

export interface QueryStreamConfig extends CursorConfig {
    /** Rows per round trip, and rows held in memory. 100 unless given. */
    batchSize?: number;
    highWaterMark?: number;
}

class RowStream extends Readable implements OperationSource {
    readonly cursor: Cursor;

    constructor(text: string, values?: unknown[] | null, config?: QueryStreamConfig) {
        const c: QueryStreamConfig = config !== undefined && config !== null ? config : {};
        const mark = c.highWaterMark !== undefined ? c.highWaterMark : 100;
        super({ objectMode: true, autoDestroy: true, highWaterMark: c.batchSize ? c.batchSize : mark });
        this.cursor = new Cursor(text, values, c);
        tidyOnClose(this);
    }

    get text(): string {
        return this.cursor.text;
    }

    /** @internal */
    _operation(link: Link, types: CustomTypesConfig): Operation {
        return this.cursor._operation(link, types);
    }

    override _read(size: number): void {
        this.cursor.read(size, (err, rows) => {
            if (err) {
                this.destroy(err);
                return;
            }
            for (let i = 0; i < rows.length; i++) {
                this.push(rows[i]);
            }
            if (rows.length < size) {
                this.push(null);
            }
        });
    }

    override _destroy(err: Error | null, callback: (err?: Error | null) => void): void {
        this.cursor.close(() => { callback(err); });
    }
}

// Exported as a value and a type; keep it this way rather than `export class`.
export const QueryStream: typeof RowStream = RowStream;
export type QueryStream = RowStream;
export default QueryStream;
