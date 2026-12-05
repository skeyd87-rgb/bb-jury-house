// Headless season sim for CI: the same 60 seasons /test.html runs, in Node.
// Exits non-zero if any season throws.
import { runSims } from '../src/test/sim.js';

const n = Number(process.argv[2]) || 60;
const r = runSims(n);
console.log(JSON.stringify({ seasons: r.seasons, errors: r.errors, results: r.results, hohWinners: r.hohWinners, promises: r.promises, betrayals: r.betrayals }, null, 2));
if (r.errors.length) {
  console.error(`${r.errors.length} of ${n} seasons failed`);
  process.exit(1);
}
console.log(`${n} simulated seasons, no errors`);
