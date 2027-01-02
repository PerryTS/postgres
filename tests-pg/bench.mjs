// Speed against the real pg, taking turns: node tests-pg/bench.mjs [--rounds 3] [--runtime node|bun]
//   [--native-pg ./program --native-ours ./program]
// Shows the best round of each: median ms and CPU ms per call.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const rounds = Number(option('--rounds', '3'));
const runtime = option('--runtime', 'node');
const command = (which) => {
    const native = option('--native-' + which, '');
    if (native !== '') return [native, []];
    const file = join('tests-pg', 'bench-' + which + '.ts');
    return runtime === 'bun' ? ['bun', [file]] : ['node', ['--import', 'tsx', file]];
};

// Where these numbers come from.
const { default: pgModule } = await import('pg');
const client = new pgModule.Client(process.env.TEST_DATABASE_URL || 'postgres://postgres@127.0.0.1:55871/postgres');
await client.connect();
const server = (await client.query('show server_version')).rows[0].server_version;
await client.end();
const cpus = os.cpus();
const version = (cmd, versionArgs) => spawnSync(cmd, versionArgs, { encoding: 'utf8' }).stdout.trim();
const system = process.platform === 'darwin' ? 'macOS ' + version('sw_vers', ['-productVersion'])
    : (version('sh', ['-c', '. /etc/os-release && echo "$PRETTY_NAME"']) || os.type()) + ', kernel ' + os.release();
console.log('CPU:      ' + cpus[0].model + ', ' + cpus.length + ' logical cores, ' + os.arch());
console.log('Memory:   ' + (os.totalmem() / 2 ** 30).toFixed(1) + ' GiB, load ' + os.loadavg()[0].toFixed(2));
console.log('System:   ' + system + (process.env.ImageOS ? ', runner image ' + process.env.ImageOS + ' ' + process.env.ImageVersion : ''));
console.log('Runs on:  ' + (option('--native-ours', '') !== '' ? 'native programs' : runtime === 'bun' ? 'Bun ' + version('bun', ['--version']) : 'Node.js ' + process.version));
console.log('Versions: PostgreSQL ' + server + ', pg ' + createRequire(import.meta.url)('pg/package.json').version + ', best of ' + rounds + ' rounds\n');

const best = { pg: new Map(), ours: new Map() };
for (let r = 0; r < rounds; r++) {
    for (const which of r % 2 === 0 ? ['pg', 'ours'] : ['ours', 'pg']) {
        const [cmd, cmdArgs] = command(which);
        const done = spawnSync(cmd, cmdArgs, { cwd, encoding: 'utf8', timeout: 60000, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
        if (done.status !== 0) {
            console.log(which + ' failed: ' + done.stdout.slice(-300) + done.stderr.slice(-300));
            process.exit(1);
        }
        for (const line of done.stdout.trim().split('\n')) {
            const [name, ms, cpu] = line.split('\t');
            const old = best[which].get(name) ?? [Infinity, Infinity];
            best[which].set(name, [Math.min(old[0], Number(ms)), Math.min(old[1], Number(cpu))]);
        }
    }
}
console.log('query'.padEnd(24) + 'ms: pg     ours    CPU ms: pg     ours   CPU ours/pg');
for (const [name, pg] of best.pg) {
    const ours = best.ours.get(name);
    console.log(name.padEnd(24) + [pg[0], ours[0]].map((n) => n.toFixed(3).padStart(7)).join('  ') + '       '
        + [pg[1], ours[1]].map((n) => n.toFixed(3).padStart(7)).join('  ') + (ours[1] / pg[1]).toFixed(2).padStart(12));
}
