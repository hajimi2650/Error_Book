/**
 * Deploy a clean runtime copy from the development workspace to a new empty folder.
 * Run only after the user has approved the preview. This script never copies data, tests or secrets.
 *
 * Usage: node scripts/deploy.mjs [target= D:\错题系统]
 */
import fs from 'node:fs';
import path from 'node:path';

const sourceRoot = path.resolve(import.meta.dirname, '..');
const targetRoot = path.resolve(process.argv[2] || 'D:\\错题系统');

if (targetRoot === sourceRoot || targetRoot.startsWith(sourceRoot + path.sep)) {
  throw new Error('Refusing to deploy inside the development workspace itself.');
}
if (fs.existsSync(targetRoot)) {
  const entries = fs.readdirSync(targetRoot, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
  if (entries.length) throw new Error(`Target ${targetRoot} is not empty; refusing to overwrite. Move it away first or choose a new folder.`);
} else {
  fs.mkdirSync(targetRoot, { recursive: true });
}

function copyFile(rel) {
  const src = path.join(sourceRoot, rel);
  if (!fs.existsSync(src)) throw new Error(`Missing release file: ${rel}`);
  const dest = path.join(targetRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  const st = fs.statSync(dest);
  console.log(`copied ${rel} (${(st.size / 1024).toFixed(1)} KB)`);
}

function copyTree(rel) {
  const src = path.join(sourceRoot, rel);
  const dest = path.join(targetRoot, rel);
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (p) => {
      const base = path.basename(p);
      if (base === 'secrets.json' || base.endsWith('.tmp') || base === '.import-tmp') return false;
      return true;
    },
  });
  console.log(`copied ${rel}/`);
}

for (const rel of ['app', 'runtime', 'docs']) copyTree(rel);
for (const rel of ['start.cmd', 'README.md', 'CHANGELOG.md']) copyFile(rel);
for (const dir of ['data', 'backups', 'exports', 'logs']) fs.mkdirSync(path.join(targetRoot, dir), { recursive: true });

// Defensive checks: the new runtime folder must start blank and contain no secret.
const forbidden = ['data/settings.json', 'data/secrets.json', 'data/subjects', 'data/usage.jsonl', '.launch.lock'];
for (const rel of forbidden) {
  if (fs.existsSync(path.join(targetRoot, rel))) throw new Error(`Clean deploy check failed: ${rel} should not exist in ${targetRoot}`);
}
if (!fs.existsSync(path.join(targetRoot, 'runtime', 'node.exe'))) throw new Error('Bundled node.exe is required for the release.');
if (!fs.existsSync(path.join(targetRoot, 'app', 'server', 'main.mjs'))) throw new Error('app/server/main.mjs missing from release.');

console.log(`\nClean release ready at: ${targetRoot}`);
console.log('Next: double-click start.cmd there to verify the blank first-run page. Create the desktop shortcut only after the user approves.');
