// `new Query(...)` for `client.query()`: the rows arrive as 'row' events, or
// all at once in the callback.

import { EventEmitter } from 'node:events';
import { QueryOperation, type Link, type Operation, type OperationSource, type QueryCallback, type QueryConfig } from './query';
import type { Result } from './result';
import type { CustomTypesConfig } from './types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Settings = QueryConfig<any[]> & { rowMode?: string; callback?: QueryCallback };

export interface QueryEvents {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    row: [row: any, result: Result];
    end: [result: Result];
    error: [err: Error];
}

export class Query extends EventEmitter<QueryEvents> implements OperationSource {
    text: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: any[] | undefined;
    name: string | undefined;
    callback: QueryCallback | undefined;
    private readonly settings: Settings;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(config: string | Settings, values?: any[] | QueryCallback, callback?: QueryCallback) {
        super();
        const settings: Settings = typeof config === 'string' ? { text: config } : { ...config };
        if (typeof values === 'function') {
            settings.callback = values;
        } else if (values) {
            settings.values = values;
        }
        if (callback !== undefined) {
            settings.callback = callback;
        }
        this.settings = settings;
        this.text = settings.text;
        this.values = settings.values;
        this.name = settings.name;
        this.callback = settings.callback;
    }

    /** @internal */
    _operation(link: Link, types: CustomTypesConfig): Operation {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const operation = new QueryOperation(this.settings, undefined, types, link, (err: any, result: any) => {
            const callback = this.callback;
            if (err) {
                if (callback !== undefined) {
                    callback(err, undefined);
                } else {
                    this.emit('error', err);
                }
                return;
            }
            if (callback !== undefined) {
                callback(null, result);
            }
            this.emit('end', result);
        });
        operation.watch(
            (row: unknown, result: Result) => { this.emit('row', row, result); },
            () => this.callback !== undefined || this.listenerCount('row') === 0
        );
        return operation;
    }
}
