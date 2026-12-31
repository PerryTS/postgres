import { createPool } from '../src/index';
import { compare } from './cases';

// Until there is a pg-compatible entry: this package's own pool behind pg's constructor.
const driver = {
    Pool: function (options: any) { return createPool({ ...options, url: options.connectionString }); },
};
compare(driver, process.argv[2]).then(() => process.exit(0), (e) => { console.log('crashed\t' + e.message); process.exit(1); });
