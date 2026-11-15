// Fixes a real Windows build bug in node-pty@1.1.0's bundled winpty
// dependency: two of its gyp actions invoke
//   cmd /c "cd shared && <script>.bat"
// which fails with "'<script>.bat' is not recognized" on this toolchain
// (npm 11 / node-gyp's cmd invocation doesn't resolve the relative cd the
// way winpty.gyp expects). This is not a code bug in Catalase — it's an
// upstream node-pty/winpty packaging issue on Windows — but until it's
// fixed upstream, run this once after `npm install` (before building
// native modules) to work around it:
//
//   1. Hardcode WINPTY_COMMIT_HASH to 'none' (cosmetic value only, baked
//      into the compiled binary for debug purposes — not functional).
//   2. Pre-generate gen/GenVersion.h by running UpdateGenVersion.bat
//      directly (bypassing the broken `cd shared &&` wrapper), then point
//      the gyp include path at the literal 'gen' directory.
//
// Safe to run multiple times (idempotent). See TODO.md "Integrated
// Terminal" section for the full incident writeup.
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

// winpty (and this whole workaround) is Windows-only — node-pty uses a
// completely different native PTY backend on Linux/macOS with no cmd.exe/
// .bat dependency at all, so there's nothing to patch there. Without this
// guard, `npm install` on Linux/macOS fails outright (cmd.exe doesn't
// exist) even though nothing on those platforms actually needed this fix
// — found while building a Linux installer via Docker.
if (process.platform !== 'win32') {
  console.log('[fix-node-pty] Not on Windows — winpty is not used on this platform, skipping.');
  process.exit(0);
}

const winptyDir = path.join(__dirname, '..', 'node_modules', 'node-pty', 'deps', 'winpty', 'src');
const gypPath = path.join(winptyDir, 'winpty.gyp');
const sharedDir = path.join(winptyDir, 'shared');
const genDir = path.join(winptyDir, 'gen');

if (!fs.existsSync(gypPath)) {
  console.log('[fix-node-pty] node-pty/winpty not installed — nothing to fix, skipping.');
  process.exit(0);
}

let gyp = fs.readFileSync(gypPath, 'utf-8');
let changed = false;

const commitHashLine = /'WINPTY_COMMIT_HASH%':\s*'<!\(cmd \/c "cd shared && GetCommitHash\.bat"\)',/;
if (commitHashLine.test(gyp)) {
  gyp = gyp.replace(commitHashLine, "'WINPTY_COMMIT_HASH%': 'none',");
  changed = true;
}

const genVersionLine = /'<!\(cmd \/c "cd shared && UpdateGenVersion\.bat <\(WINPTY_COMMIT_HASH\)"\)',/;
if (genVersionLine.test(gyp)) {
  gyp = gyp.replace(genVersionLine, "'gen',");
  changed = true;
}

if (changed) {
  fs.writeFileSync(gypPath, gyp);
  console.log('[fix-node-pty] Patched winpty.gyp (hardcoded commit hash, fixed include path).');
} else {
  console.log('[fix-node-pty] winpty.gyp already patched or upstream fixed it — no changes needed.');
}

const genHeaderPath = path.join(genDir, 'GenVersion.h');
if (!fs.existsSync(genHeaderPath)) {
  fs.mkdirSync(genDir, { recursive: true });
  const scriptPath = path.join(sharedDir, 'UpdateGenVersion.bat');
  execSync(`"${scriptPath}" none`, { cwd: sharedDir, stdio: 'inherit', shell: 'cmd.exe' });
  console.log('[fix-node-pty] Generated gen/GenVersion.h.');
} else {
  console.log('[fix-node-pty] gen/GenVersion.h already exists — skipping.');
}
