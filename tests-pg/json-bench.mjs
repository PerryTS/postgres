// node tests-pg/json-bench.mjs [--rounds 5] [--only node|bun|perry] [--perry folder with compiled json-bench-pg and json-bench-ours]
import { spawnSync } from 'node:child_process';
import os from 'node:os';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const rounds = Number(option('--rounds', '5'));
const folder = option('--perry', '');
const scale = Number(option('--scale', '1'));
const runtimes = { node: (w) => ['node', '--import', 'tsx', `tests-pg/json-bench-${w}.ts`], bun: (w) => ['bun', `tests-pg/json-bench-${w}.ts`] };
if (folder) runtimes.perry = (w) => [`${folder}/json-bench-${w}`];
const only = option('--only', '');
for (const rt of Object.keys(runtimes)) if (only && rt !== only) delete runtimes[rt];
const ways = [['pg, JSON.stringify', 'pg', 'objects'], ['ours, JSON.stringify', 'ours', 'objects'], ['ours, direct', 'ours', 'direct'], ['ours, json_agg on the server', 'ours', 'server']];
const sizes = [[100, 2000, 'same'], [10000, 60, 'same'], [10000, 60, 'varied'], [10000, 60, 'nulls']];
const PEAK = 'import os,sys\npid=os.fork()\nif pid==0: os.execvp(sys.argv[1],sys.argv[1:])\n'
    + '_,status,u=os.wait4(pid,0)\nprint("peak\\t%d"%u.ru_maxrss)\nsys.exit(0 if status==0 else 1)';
const unit = process.platform === 'darwin' ? 1048576 : 1024;

const cells = [];
for (const rt of Object.keys(runtimes)) for (const size of sizes) for (const way of ways) cells.push({ rt, size, way, cpu: [], ms: [], peak: [] });
for (let r = 0; r < rounds; r++) {
    for (const c of cells.map((c) => ({ c, k: Math.random() })).sort((a, b) => a.k - b.k).map((x) => x.c)) {
        const [rows, calls, kind] = c.size;
        const done = spawnSync('python3', ['-c', PEAK, ...runtimes[c.rt](c.way[1]), c.way[2], rows, Math.ceil(calls * scale), kind].map(String), { encoding: 'utf8', timeout: 120000 });
        if (done.status !== 0) {
            console.log(c.rt + ' ' + c.way[0] + ' failed: ' + (done.stdout + done.stderr).slice(-1500));
            process.exit(1);
        }
        for (const key of ['cpu', 'ms', 'peak']) c[key].push(Number(done.stdout.match(new RegExp('^' + key + '\\t(.*)$', 'm'))[1]));
    }
}
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
console.log(os.cpus()[0].model + ', ' + os.cpus().length + ' cores, ' + os.type() + ', node ' + process.version + ', ' + rounds + ' rounds in random order');
console.log('Median of the rounds; CPU of the client program. json_agg moves work to the server and writes numbers and dates differently.\n');
for (const rt of Object.keys(runtimes)) for (const size of sizes) {
    console.log(rt + ', ' + size[0] + ' rows, ' + { same: 'one timestamp', varied: 'every timestamp different', nulls: 'some names NULL or Chinese' }[size[2]] + '\n' + ' '.repeat(32) + 'CPU ms  (min - max)        /pg   elapsed ms   peak MB');
    const group = cells.filter((c) => c.rt === rt && c.size === size);
    for (const c of group) {
        console.log('  ' + c.way[0].padEnd(29) + median(c.cpu).toFixed(3).padStart(7) + ('  (' + Math.min(...c.cpu).toFixed(3) + ' - ' + Math.max(...c.cpu).toFixed(3) + ')').padEnd(20)
            + (median(c.cpu) / median(group[0].cpu)).toFixed(2).padStart(5) + median(c.ms).toFixed(3).padStart(12) + (median(c.peak) / unit).toFixed(0).padStart(10));
    }
}
