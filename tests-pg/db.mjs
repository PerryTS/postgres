// A throwaway PostgreSQL for the real-database tests: node tests-pg/db.mjs start|stop|restart
// Lives in .tmp-pg/ (ignored by git), listens on 127.0.0.1 only. CI uses service containers instead.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '.tmp-pg');
const data = join(root, 'data');
const port = process.env.PG_TEST_PORT || '55871';
const bin = process.env.PG_BIN ? process.env.PG_BIN + '/' : '';
const run = (cmd, args) => execFileSync(bin + cmd, args, {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, LC_ALL: 'C' }, // macOS refuses to start the server without a valid locale
});
const ctl = (...args) => run('pg_ctl', ['-D', data, '-w', '-l', join(root, 'log'), ...args]);

const what = process.argv[2];
if (what === 'start') {
    mkdirSync(root, { recursive: true });
    if (!existsSync(data)) {
        run('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C']);
        appendFileSync(join(data, 'postgresql.conf'),
            "\nlisten_addresses='127.0.0.1'\nport=" + port + "\nunix_socket_directories=''\nfsync=off\nmax_connections=100\n");
    }
    ctl('start');
    console.log('postgres://postgres@127.0.0.1:' + port + '/postgres');
} else if (what === 'restart') {
    ctl('restart', '-m', 'fast');
} else if (what === 'stop') {
    ctl('stop', '-m', 'fast');
} else {
    console.error('usage: node tests-pg/db.mjs start|stop|restart');
    process.exit(2);
}
