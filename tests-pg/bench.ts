// The work of one benchmark run; prints name, median ms, CPU ms per call.
import { databaseUrl } from './env';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const COLUMNS = "g as id, (g*7)::bigint as big, 'customer name '||g as name, (g*1.25)::numeric(12,2) as amount, "
    + "g%2=0 as active, now() as at, current_date as day, 'note '||g as note";

async function measure(name: string, count: number, f: () => Promise<Any>): Promise<void> {
    for (let i = 0; i < count / 4; i++) await f();
    const times: number[] = [];
    const before = process.cpuUsage();
    for (let i = 0; i < count; i++) {
        const start = performance.now();
        await f();
        times.push(performance.now() - start);
    }
    const after = process.cpuUsage();
    times.sort((a, b) => a - b);
    const cpu = (after.user + after.system - before.user - before.system) / 1000 / count;
    console.log(name + '\t' + times[Math.floor(count / 2)].toFixed(3) + '\t' + cpu.toFixed(3));
}

export async function bench(D: Any): Promise<void> {
    const p = new D.Pool({ connectionString: databaseUrl(), max: 1 });
    const table = 'bench_' + process.pid;
    await p.query('create table ' + table + ' as select g as id, md5(g::text) as name, g*1.5 as amount from generate_series(1,20000) g');
    await p.query('create unique index on ' + table + '(id)');
    const byId = 'select id, name, amount from ' + table + ' where id = $1';
    let k = 0;
    const next = (): number => (k++ % 20000) + 1;
    const rows = (n: number): Promise<Any> => p.query('select ' + COLUMNS + ' from generate_series(1,' + n + ') g');
    const check = await rows(100);
    if (check.rows.length !== 100 || check.rows[99].name !== 'customer name 100') throw new Error('wrong rows');
    await measure('select 1', 2000, () => p.query('select 1 as x'));
    await measure('1 row by id', 2000, () => p.query(byId, [next()]));
    await measure('100 rows', 500, () => rows(100));
    await measure('1000 rows', 100, () => rows(1000));
    await measure('10000 rows', 20, () => rows(10000));
    const q = new D.Pool({ connectionString: databaseUrl(), max: 10 });
    await measure('50 at once, pool of 10', 200, () => {
        const all: Promise<Any>[] = [];
        for (let i = 0; i < 50; i++) all.push(q.query(byId, [next()]));
        return Promise.all(all);
    });
    await q.end();
    await p.query('drop table ' + table);
    await p.end();
}
