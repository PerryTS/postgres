import type { Readable, Writable } from 'node:stream';
import { isPerry } from '../transport/net-socket';

/**
 * A destroyed stream must give its connection back. That is the work of
 * `_destroy`, which not every release of Perry calls; 'close' always comes.
 * Doing it twice is harmless.
 */
export function tidyOnClose(stream: Readable | Writable): void {
    if (isPerry()) {
        stream.once('close', () => {
            const err = stream.errored;
            stream._destroy(err !== undefined ? err : null, () => {});
        });
    }
}
