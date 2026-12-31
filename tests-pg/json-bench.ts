// One way of getting a result as JSON bytes, as an HTTP answer needs them:
// json-bench <objects|direct|server> <rows> <calls> <same|varied>
import { databaseUrl } from './env';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function jsonBench(D: any): Promise<void> {
    const mode = process.argv[2];
    const rows = Number(process.argv[3]);
    const calls = Number(process.argv[4]);
    const at = process.argv[5] === 'varied' ? "now() + g * interval '61.007 s'" : 'now()';
    const name = process.argv[5] === 'nulls' ? "case when g%5=0 then null when g%7=0 then '客戶 '||g else 'customer name '||g end" : "'customer name '||g";
    const query = "select g as id, (g*7)::bigint as big, " + name + " as name, (g*1.25)::numeric(12,2) as amount, "
        + 'g%2=0 as active, ' + at + " as at, current_date as day, 'note '||g as note from generate_series(1," + rows + ') g';
    const p = new D.Pool({ connectionString: databaseUrl(), max: 1 });
    const once = async (): Promise<Buffer> => {
        if (mode === 'direct') return (await p.query({ text: query, rowMode: 'json' })).json;
        if (mode === 'server') return Buffer.from((await p.query('select json_agg(t)::text as j from (' + query + ') t')).rows[0].j);
        return Buffer.from(JSON.stringify((await p.query(query)).rows));
    };
    for (let i = 0; i < calls / 5; i++) await once();
    const before = process.cpuUsage();
    const start = Date.now();
    let size = 0;
    for (let i = 0; i < calls; i++) size = (await once()).length;
    const ms = Date.now() - start;
    const cpu = process.cpuUsage(before);
    if (size < rows * 90) throw new Error('wrong size ' + size);
    console.log('cpu\t' + ((cpu.user + cpu.system) / 1000 / calls).toFixed(4));
    console.log('ms\t' + (ms / calls).toFixed(4));
    await p.end();
}
