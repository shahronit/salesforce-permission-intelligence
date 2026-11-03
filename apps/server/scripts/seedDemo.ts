import { seedDemo } from '../src/seedDemo.js';

const force = process.argv.includes('--force');
const result = await seedDemo({ force });
if (result.skipped) {
  console.log(result.reason);
  process.exit(0);
}
console.log('Demo data ready for a management walkthrough.');
console.log(`  Production: ${result.production?.alias}  run ${result.production?.runId}`);
console.log(`  UAT:        ${result.sandbox?.alias}  run ${result.sandbox?.runId}`);
console.log(`  Comparison: ${result.comparisonId}`);
console.log('Open http://localhost:5173 and walk Home → Connect Salesforce → Pull permissions → Check a spreadsheet → Update your matrix.');
