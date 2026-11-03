import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const min = [20, 11];
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < min[0] || (major === min[0] && minor < min[1])) {
  console.error(`Node.js ${min[0]}.${min[1]} or later is required. This machine has ${process.versions.node}.`);
  process.exit(1);
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const install = spawnSync(npm, ['ci'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
if (install.status !== 0) process.exit(install.status ?? 1);

const sf = path.join(
  root,
  'node_modules',
  '@salesforce',
  'cli',
  'bin',
  'run.js',
);
const sqlite = path.join(root, 'node_modules', 'better-sqlite3');
if (!fs.existsSync(sf)) {
  console.error('Salesforce CLI did not install. Delete node_modules and run npm run setup again.');
  process.exit(1);
}
if (!fs.existsSync(sqlite)) {
  console.error('better-sqlite3 did not install. On Windows, install the Visual Studio C++ build tools, then run npm run setup again.');
  process.exit(1);
}

console.log('');
console.log('Dependencies are installed. Next:');
console.log('  npm run dev');
console.log('Then open http://localhost:5173 and use Connect Salesforce.');
