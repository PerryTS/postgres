// Runs the test suites of node-postgres itself (pg, pg-pool, pg-cursor, pg-query-stream and pg-copy-streams), each
// file once with the real packages and once with this driver in their place. Needs git, npm and a database.
//   node tests-pg/official.mjs [--originals] [part of a file name]
// With --originals only pg and pg-pool are replaced; the original cursor and streams run on this client.
// Exit code 1 when a file that passes with pg does not pass here and is not in KNOWN below.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// What does not pass here, and how many tests of the file do. A file with a plain script stops at its first failure.
const INTERNAL = 'reaches into the private parts of pg';
const KNOWN = {
    'pg/test/integration/client/error-handling-tests.js': [14, INTERNAL + ' (client.connection.emit)'],
    'pg/test/integration/client/huge-numeric-tests.js': [0, 'sets parsers on the pg-types package; here they are set on `types`'],
    'pg/test/integration/client/pipeline-portal-tests.js': [0, 'pg refuses cursors with `pipeline: true`; here they run'],
    'pg/test/integration/client/query-error-handling-prepared-statement-tests.js': [1, 'counts the server processes the test before it left behind'],
    'pg-pool/test/index.js': [18, 'the option `binary`, which is refused here'],
    'pg-cursor/test/close.js': [5, INTERNAL + ' (client.connection.sync)'],
    'pg-cursor/test/late-messages.js': [0, INTERNAL + ' (cursor.submit with a made-up connection)'],
    'pg-copy-streams/test/copy-from.js': [25, INTERNAL + ' (client.connection.once)'],
    'pg-copy-streams/test/copy-to.js': [25, INTERNAL + ' (stream.submit); and a COPY message arrives whole, not in pieces'],
};

const args = process.argv.slice(2);
const originals = args[0] === '--originals' && args.shift() !== '';
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const require = createRequire(import.meta.url);
const version = require('pg/package.json').version;
const T = join(root, 'node_modules', '.cache', 'official-' + version); // where `bun test` does not look
const P = join(T, 'np', 'packages');
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd: cwd, stdio: ['ignore', 'ignore', 'inherit'] });

if (!existsSync(join(T, 'ready'))) {
    rmSync(T, { recursive: true, force: true });
    mkdirSync(T, { recursive: true });
    const np = join(T, 'np');
    sh('git', ['clone', '-q', '-c', 'advice.detachedHead=false', '--depth', '1', '--branch', 'pg@' + version, 'https://github.com/brianc/node-postgres', np], T);
    const copy = join(P, 'pg-copy-streams');
    sh('git', ['clone', '-q', 'https://github.com/brianc/node-pg-copy-streams', copy], T);
    sh('git', ['checkout', '-q', '5ff8b2364abe05ec5f735bdf591efa1aadf0dfb9'], copy); // 7.0.0
    renameSync(join(np, 'package.json'), join(np, 'package.json.off'));
    writeFileSync(join(np, 'package.json'), '{"private":true}\n');
    const install = (where, packages) => sh('npm', ['i', '--silent', '--legacy-peer-deps', '--no-audit', '--no-fund', '--ignore-scripts', ...packages], where);
    install(np, ['pg-protocol@1.16.1', 'pg-types@2.2.0', 'pgpass@1.0.6', 'pg-int8@1.0.1', 'mocha@11.8.2', 'expect.js@0.3.1', 'lodash@4.18.1', 'async@3.2.6', 'co@4.6.0',
        'co-mocha@1.2.2', 'bluebird@3.7.2', 'concat-stream@2.0.0', 'csv-parse@7.0.3', 'csv-parser@3.2.1', 'stream-spec@0.3.6', 'JSONStream@1.3.5', 'stream-tester@0.0.5', 'tsx@4.23.18']);
    mkdirSync(join(T, 'async2'));
    writeFileSync(join(T, 'async2', 'package.json'), '{"private":true}\n');
    install(join(T, 'async2'), ['async@2.6.4']);
    cpSync(join(T, 'async2', 'node_modules'), join(P, 'pg', 'node_modules'), { recursive: true });
    for (const name of ['pg', 'pg-pool', 'pg-cursor', 'pg-query-stream', 'pg-connection-string', 'pg-copy-streams']) {
        rmSync(join(np, 'node_modules', name), { recursive: true, force: true });
        symlinkSync(join('..', 'packages', name), join(np, 'node_modules', name));
    }
    writeFileSync(join(T, 'ready'), '');
}
sh('npm', ['run', '--silent', 'build'], root);

// With OURS=1 the entry points of pg and its companions lead to this driver; the tests stay as they are.
const hook = join(T, 'hook.cjs');
writeFileSync(hook, `
if (process.env.OURS) {
    const Module = require('module');
    const real = require('fs').realpathSync;
    const dist = ${JSON.stringify(join(root, 'dist', 'pg') + '/')};
    const packages = ${JSON.stringify(P + '/')};
    const pg = { ...require(dist + 'index.js') };
    delete pg.default;
    delete pg.__esModule;
    Object.defineProperty(pg.Pool.prototype, '_clients', { get() { return this.clients; } });
    const copy = require(dist + 'copy-streams.js');
    const ours = new Map([
        ['pg/lib/index.js', pg], ['pg/lib/client.js', pg.Client], ['pg-pool/index.js', pg.Pool],
        ['pg-cursor/index.js', require(dist + 'cursor.js').default],
        ['pg-query-stream/src/index.ts', require(dist + 'query-stream.js').default],
        ['pg-copy-streams/index.js', { from: copy.from, to: copy.to }],
    ].map(([file, value]) => [real(packages + file), value]));
    if (process.env.OURS === 'pg') {
        // The original companion packages on this client.
        for (const file of [...ours.keys()]) if (!file.startsWith(real(packages + 'pg') + '/') && !file.startsWith(real(packages + 'pg-pool') + '/')) ours.delete(file);
    }
    const load = Module._load;
    Module._load = function (request, parent, isMain) {
        if (!isMain) {
            let file = '';
            try { file = real(Module._resolveFilename(request, parent)); } catch { /* built in */ }
            if (ours.has(file)) return ours.get(file);
        }
        return load.apply(this, arguments);
    };
}
`);

const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const jobs = walk(join(P, 'pg/test/integration')).filter((f) => f.endsWith('-tests.js') && !f.endsWith('/699-tests.js')) // 699 never ends, with pg either
    .map((f) => ({ file: f, cwd: join(P, 'pg'), mocha: false, args: ['-r', hook, f] }));
const mocha = join(T, 'np/node_modules/mocha/bin/_mocha');
// Left out: helpers, a program the pool tests start themselves, and replication (copy-both), which is not here.
for (const [name, ext, skip] of [['pg-pool', '.js', ['setup.js', 'idle-timeout-exit.js']], ['pg-cursor', '.js', []],
    ['pg-query-stream', '.ts', ['helper.ts']], ['pg-copy-streams', '.js', ['obuf.js', 'copy-both.js']]]) {
    for (const f of walk(join(P, name, 'test')).filter((p) => p.endsWith(ext) && !skip.some((s) => p.endsWith('/' + s)))) {
        jobs.push({
            file: f, cwd: join(P, name), mocha: true,
            args: ['--expose-gc', '-r', hook, ...(ext === '.ts' ? ['--import', join(T, 'np/node_modules/tsx/dist/loader.mjs')] : []),
                mocha, '--no-config', '--exit', '--timeout', '15000', '--reporter', 'json', ...(name === 'pg-pool' ? ['-r', 'co-mocha'] : []), f],
        });
    }
}

const db = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55871/postgres');
const env = {
    ...process.env, PGHOST: db.hostname, PGPORT: db.port || '5432', PGUSER: db.username, PGDATABASE: db.pathname.slice(1),
    PGPASSWORD: decodeURIComponent(db.password), TZ: 'America/New_York',
};
function run(job, ours) {
    return new Promise((resolve) => {
        let text = '';
        const child = spawn('node', job.args, { cwd: job.cwd, env: ours ? { ...env, OURS: originals ? 'pg' : 'all' } : env });
        const timer = setTimeout(() => { text += '\nstopped after 45 s'; child.kill('SIGKILL'); }, 45000);
        child.stdout.on('data', (d) => { text += d; });
        child.stderr.on('data', (d) => { text += d; });
        child.on('close', (code) => {
            clearTimeout(timer);
            const r = { ok: code === 0, passed: (text.match(/✔/g) || []).length, why: text.slice(-700) };
            if (job.mocha) {
                r.passed = 0;
                try {
                    const report = JSON.parse(text.slice(text.indexOf('{\n  "stats"'), text.lastIndexOf('}') + 1));
                    r.passed = report.stats.passes;
                    r.why = report.failures.map((f) => f.fullTitle + ': ' + (f.err.message || '').slice(0, 300)).join('\n');
                } catch { /* no report */ }
            }
            resolve(r);
        });
    });
}
const good = (name, r) => KNOWN[name] !== undefined ? r.ours.passed >= KNOWN[name][0]
    : r.pg.ok ? r.ours.ok && r.ours.passed === r.pg.passed : r.ours.passed >= r.pg.passed;

const todo = jobs.filter((j) => j.file.includes(args[0] ?? '') && !(originals && /^(pg|pg-pool)\//.test(relative(P, j.file))));
const results = new Map();
let next = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < todo.length) {
        const job = todo[next++];
        results.set(relative(P, job.file), { pg: await run(job, false), ours: await run(job, true) });
    }
}));
// Some tests end every connection of the server, those of their neighbours too. Alone, a failure counts.
for (const job of todo) {
    const name = relative(P, job.file);
    const r = results.get(name);
    if (!r.pg.ok || !good(name, r)) {
        results.set(name, { pg: r.pg.ok ? r.pg : await run(job, false), ours: await run(job, true) });
    }
}

const table = {};
let bad = 0;
for (const [name, r] of [...results].sort()) {
    const row = table[name.split('/')[0]] ??= { files: 0, 'tests passed with pg': 0, 'tests passed here': 0 };
    row.files += 1;
    row['tests passed with pg'] += r.pg.passed;
    row['tests passed here'] += r.ours.passed;
    if (!good(name, r)) {
        bad += 1;
        console.log('FAIL  ' + name + ' (pg ' + r.pg.passed + ', here ' + r.ours.passed + ')\n' + r.ours.why);
    } else if (!r.pg.ok && KNOWN[name] === undefined) {
        console.log('pg    ' + name + ': does not pass with pg either (pg ' + r.pg.passed + ', here ' + r.ours.passed + ')');
    } else if (!r.ours.ok) {
        console.log('known ' + name + ' (pg ' + r.pg.passed + ', here ' + r.ours.passed + '): ' + KNOWN[name][1]);
    }
}
console.table(table);
console.log(results.size + ' files of pg ' + version + ', ' + bad + ' with an unknown difference');
process.exit(bad === 0 ? 0 : 1);
