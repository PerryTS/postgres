// Shared by the real-database programs. They run unchanged on Node, Bun and compiled by Perry.
import { execSync } from 'node:child_process';

export function databaseUrl(): string {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined || url === '') {
        return 'postgres://postgres@127.0.0.1:55871/postgres';
    }
    return url;
}

/** Restart the whole server (docker restart in CI, pg_ctl locally). */
export function restartServer(): void {
    const cmd = process.env.PG_RESTART_CMD;
    execSync(cmd === undefined || cmd === '' ? 'node tests-pg/db.mjs restart' : cmd, { stdio: 'ignore' });
}

export function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

/** Fail instead of hanging forever when an answer never comes. */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => { reject(new Error('NO ANSWER in ' + ms + ' ms')); }, ms);
        p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
}
