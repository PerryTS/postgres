// This package on Node.js, Bun and compiled by Perry, and pg on Node.js, taking turns on one machine.
//   node tests-pg/runtimes.mjs [--rounds 3]        needs bun and perry on the PATH, or PERRY=/path/to/perry
// Node.js and Bun run the same bundled JavaScript, so that no loader slows them. Shows the best round of each.
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import pg from 'pg';

const cwd = join(dirname(fileURLToPath(import.meta.url)), '..');
const at = process.argv.indexOf('--rounds');
const rounds = at > 0 ? Number(process.argv[at + 1]) : 3;
const perry = process.env.PERRY || 'perry';
const out = join(cwd, 'tests-pg', 'out');
mkdirSync(out, { recursive: true });

function run(cmd, args) {
    const done = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 600000, maxBuffer: 1 << 28 });
    if (done.status !== 0) {
        console.log([cmd, ...args].join(' ') + ' failed: ' + (done.error ?? '') + (done.stdout ?? '').slice(-1500) + (done.stderr ?? '').slice(-1500));
        process.exit(1);
    }
    return done;
}

const OURS = ['bench-ours', 'bench-main'];
const PG = ['bench-pg', 'bench-main-pg'];
for (const name of [...OURS, ...PG, 'bench-start']) {
    buildSync({ entryPoints: [join(cwd, 'tests-pg', name + '.ts')], outfile: join(out, name + '.cjs'), bundle: true, platform: 'node', external: ['pg-native'], logLevel: 'error' });
}
for (const name of [...OURS, 'bench-start']) run(perry, ['compile', join('tests-pg', name + '.ts'), '-o', join(out, name)]);

const js = (cmd, name) => [cmd, [join(out, name + '.cjs')]];
const RUNTIMES = {
    'pg, Node.js': PG.map((name) => js('node', name)),
    'Node.js': OURS.map((name) => js('node', name)),
    Bun: OURS.map((name) => js('bun', name)),
    Perry: OURS.map((name) => [join(out, name), []]),
};
const names = Object.keys(RUNTIMES);
const best = new Map(); // query → runtime → [ms, CPU ms]
for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < names.length; i++) {
        const who = names[(i + r) % names.length];
        for (const [cmd, args] of RUNTIMES[who]) {
            for (const line of run(cmd, args).stdout.trim().split('\n')) {
                const [query, ms, cpu] = line.split('\t');
                if (!best.has(query)) best.set(query, new Map());
                const old = best.get(query).get(who) ?? [Infinity, Infinity];
                best.get(query).set(who, [Math.min(old[0], Number(ms)), Math.min(old[1], Number(cpu))]);
            }
        }
    }
}

const client = new pg.Client(process.env.TEST_DATABASE_URL || 'postgres://postgres@127.0.0.1:55871/postgres');
await client.connect();
const server = (await client.query('show server_version')).rows[0].server_version;
await client.end();
const word = (cmd) => run(cmd, ['--version']).stdout.trim();
console.log(`${os.cpus()[0].model}, ${os.cpus().length} logical cores, ${process.platform} ${os.arch()}. Node.js ${process.version}, Bun ${word('bun')}, ${word(perry)}, PostgreSQL ${server}. Best of ${rounds} rounds.`);

const number = (n) => (n < 1 ? n.toFixed(3) : n < 100 ? n.toFixed(2) : n.toFixed(0));
const table = (title, head, rows) => console.log(`\n**${title}**\n\n| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n` + rows.map((r) => `| ${r.join(' | ')} |`).join('\n'));
const queries = [...best.keys()].filter((q) => !q.startsWith('memory'));
for (const [k, title] of [[0, 'Wall time per call, ms (median)'], [1, 'CPU time per call, ms']]) {
    table(title, ['', ...names, 'Perry / Node.js'], queries.map((q) => {
        const of = (who) => best.get(q).get(who)[k];
        return [q, ...names.map((who) => number(of(who))), (of('Perry') / of('Node.js')).toFixed(2)];
    }));
}

const memory = best.get('memory at the end, MB');
table('Memory of the process after all queries of the `pg` entry, MB (least of the rounds)', ['', ...names], [['resident memory', ...names.map((who) => memory.get(who)[0].toFixed(0))]]);

// A short program: start, connect, one query, end.
const START = { 'Node.js': js('node', 'bench-start'), Bun: js('bun', 'bench-start'), Perry: [join(out, 'bench-start'), []] };
const lives = new Map(Object.keys(START).map((who) => [who, []]));
for (let i = 0; i < 31; i++) {
    for (const [who, [cmd, args]] of Object.entries(START)) {
        const t = performance.now();
        run(cmd, args);
        if (i > 0) lives.get(who).push(performance.now() - t); // the first fills the file cache
    }
}
const peak = ([cmd, args]) => {
    const linux = process.platform === 'linux';
    const text = run('/usr/bin/time', [...(linux ? ['-f', '%M'] : ['-l']), cmd, ...args]).stderr;
    return linux ? Number(text.trim().split('\n').pop()) / 1024 : Number(/(\d+)\s+maximum resident/.exec(text)[1]) / 1048576;
};
table('A program that connects, runs `select 1` and ends', ['', ...Object.keys(START)], [
    ['whole run, ms (median of 30)', ...[...lives.values()].map((t) => t.sort((a, b) => a - b)[15].toFixed(0))],
    ['peak memory, MB', ...Object.values(START).map((c) => peak(c).toFixed(0))],
]);
console.log(`\nThe Perry program is one file of ${(statSync(join(out, 'bench-start')).size / 1048576).toFixed(1)} MB.`);
