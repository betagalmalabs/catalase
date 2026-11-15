// Writes main/build-info.json ({"build": "YYYYMMDD.<shortsha>"}) for the About
// panel. SemVer build metadata: display only, never in package.json or the
// installer filename. Run by dist:* via `npm run build-info`; gitignored.
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

let sha = 'nogit';
try { sha = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim(); } catch { /* not a checkout */ }
const d = new Date();
const date = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
const build = `${date}.${sha}`;
fs.writeFileSync(path.join(__dirname, '..', 'main', 'build-info.json'), JSON.stringify({ build }) + '\n');
console.log(`[build-info] ${build}`);
