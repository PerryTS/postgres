// Runs the same calls through the real pg and through this package, and compares every answer.
//   node tests-pg/compare.mjs [--runtime node|bun] [--ours ./native-program] [group ...]
// Exit code 1 when an answer differs or a run does not finish.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => {
    const i = args.indexOf(name);
    return i < 0 ? fallback : args.splice(i, 2)[1];
};
const runtime = option('--runtime', 'node');
const native = option('--ours', '');
const groups = args.length > 0 ? args : ['values', 'params', 'results', 'types', 'pool', 'client', 'api', 'lost', 'cursor', 'copy'];
const zones = ['Asia/Taipei', 'America/New_York'];

const out = join(here, 'out');
mkdirSync(out, { recursive: true });

function run(cmd, cmdArgs, tz) {
    return new Promise((resolve) => {
        const child = spawn(cmd, cmdArgs, { cwd: join(here, '..'), env: { ...process.env, TZ: tz, NODE_NO_WARNINGS: '1' } });
        let text = '';
        child.stdout.on('data', (b) => { text += b; });
        child.stderr.on('data', (b) => { text += 'stderr\t' + b; });
        const timer = setTimeout(() => { text += 'killed\tafter 50 s\n'; child.kill('SIGKILL'); }, 50000);
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, lines: text.trim().split('\n') }); });
    });
}
const script = (file, group) => runtime === 'bun'
    ? ['bun', [join('tests-pg', file), group]]
    : ['node', ['--import', 'tsx', join('tests-pg', file), group]];

let same = 0;
let different = 0;
async function one(group, tz) {
    // Programs that restart the server must not run at the same time.
    const jobs = [() => run(...script('run-pg.ts', group), tz), () => (native !== '' ? run(native, [group], tz) : run(...script('run-ours.ts', group), tz))];
    const [pg, ours] = group === 'restart' ? [await jobs[0](), await jobs[1]()] : await Promise.all(jobs.map((f) => f()));
    const label = group + '.' + tz.replace('/', '-');
    writeFileSync(join(out, label + '.pg.txt'), pg.lines.join('\n') + '\n');
    writeFileSync(join(out, label + '.ours.txt'), ours.lines.join('\n') + '\n');
    if (pg.code !== 0) {
        different += 1;
        console.log('DIFF  ' + label + ': pg itself did not finish: ' + pg.lines.slice(-2).join(' '));
    }
    const mine = new Map(ours.lines.map((l) => [l.split('\t')[0], l]));
    for (const l of pg.lines) {
        const name = l.split('\t')[0];
        if (mine.get(name) === l) {
            same += 1;
        } else {
            different += 1;
            console.log('DIFF  ' + label + ' | ' + name + '\n        pg:   ' + l.slice(name.length + 1).slice(0, 700) + '\n        ours: ' + (mine.get(name) ?? 'no answer').slice(name.length + 1).slice(0, 700));
        }
        mine.delete(name);
    }
    for (const l of mine.values()) {
        different += 1;
        console.log('DIFF  ' + label + ' | extra line from ours: ' + l.slice(0, 700));
    }
}
if (groups.includes('restart')) {
    for (const g of groups) await one(g, zones[0]);
} else {
    await Promise.all(groups.map((g) => Promise.all(zones.map((tz) => one(g, tz)))));
}
console.log(same + ' answers the same as pg, ' + different + ' different (' + (native !== '' ? native : runtime) + ')');
process.exit(different === 0 ? 0 : 1);
