// Catalase — packaged-app check.
//
// The packaging rules in electron-builder.config.js strip files from the
// runtime dependencies (test/ and docs/ folders, *.d.ts, *.map) to keep the
// installer small. The unit tests run against an unpacked node_modules, so
// they cannot tell if a stripped file was one the installed app needs. This
// reads the built app instead and fails when:
//   * a packaged module's entry point (package.json "main") is missing;
//   * a main-process file requires a relative file that is not packaged;
//   * pyright was not unpacked beside the archive (the language server runs
//     from disk, not from inside app.asar), or its bin target is missing;
//   * the bundled ai-backend executable is not in resources.
//
// Usage:  node scripts/check-packaged-app.js <resources dir>
//   e.g.  node scripts/check-packaged-app.js dist/win-unpacked/resources
// Needs @electron/asar, which electron-builder already depends on.
const fs = require('node:fs');
const path = require('node:path');

const posix = path.posix;

function normalize(p) {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

function candidates(target) {
  return [
    target, `${target}.js`, `${target}.json`, `${target}.cjs`, `${target}.mjs`, `${target}.node`,
    `${target}/index.js`, `${target}/index.cjs`, `${target}/index.mjs`, `${target}/index.json`,
  ];
}

// files: every path inside the app (asar entries or a plain app folder).
// unpacked: paths that exist on disk beside the archive.
// readText(p): contents of a packaged file.
function checkPackagedApp({ files, unpacked, readText, resourceNames = [] }) {
  const problems = [];
  const has = (p) => files.has(p);
  const hasAny = (target) => candidates(target).some(has);

  if (!has('main/main.js')) problems.push('main/main.js is not packaged.');

  for (const file of files) {
    const mod = file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/);
    if (!mod) continue;
    let pkg;
    try {
      pkg = JSON.parse(readText(file));
    } catch {
      problems.push(`${file} is missing or not valid JSON.`);
      continue;
    }
    if (!pkg.main && pkg.exports) continue; // entry is described by "exports"; checked at run time
    const entry = posix.normalize(posix.join(`node_modules/${mod[1]}`, pkg.main || 'index.js'));
    if (!hasAny(entry)) problems.push(`${mod[1]}: entry point "${pkg.main || 'index.js'}" is not packaged.`);
  }

  for (const file of files) {
    if (!/^main\/.*\.js$/.test(file)) continue;
    const text = readText(file);
    for (const m of text.matchAll(/require\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g)) {
      const target = posix.normalize(posix.join(posix.dirname(file), m[2]));
      if (!hasAny(target)) problems.push(`${file} requires "${m[2]}", which is not packaged.`);
    }
  }

  if (!unpacked.has('node_modules/pyright/package.json')) {
    problems.push('pyright was not unpacked (asarUnpack); the language server cannot start from inside app.asar.');
  } else {
    try {
      const pkg = JSON.parse(readText('node_modules/pyright/package.json'));
      const bins = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin || {});
      for (const bin of bins) {
        const target = posix.normalize(posix.join('node_modules/pyright', bin));
        if (!unpacked.has(target)) problems.push(`pyright bin "${bin}" is not unpacked.`);
      }
    } catch {
      problems.push('pyright package.json could not be read.');
    }
  }

  if (!resourceNames.some((n) => /^ai-backend(\.exe)?$/.test(n))) {
    problems.push('resources/ai-backend does not contain the ai-backend executable.');
  }
  return problems;
}

function listDir(root) {
  const out = new Set();
  (function walk(dir, rel) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), next);
      else out.add(next);
    }
  })(root, '');
  return out;
}

function main(resourcesDir) {
  if (!resourcesDir || !fs.existsSync(resourcesDir)) {
    console.error(`[check-packaged] resources folder not found: ${resourcesDir || '(none given)'}`);
    return 1;
  }
  const archive = path.join(resourcesDir, 'app.asar');
  const unpackedRoot = path.join(resourcesDir, 'app.asar.unpacked');
  let files;
  let readText;
  if (fs.existsSync(archive)) {
    const asar = require('@electron/asar');
    // The archive header is a tree: nodes with "files" are folders, the rest are files.
    files = new Set();
    (function walk(node, rel) {
      for (const [name, child] of Object.entries(node.files || {})) {
        const next = rel ? `${rel}/${name}` : name;
        if (child.files) walk(child, next);
        else files.add(normalize(next));
      }
    })(asar.getRawHeader(archive).header, '');
    // asar looks entries up with the platform's separators
    readText = (p) => asar.extractFile(archive, p.split('/').join(path.sep)).toString('utf8');
  } else {
    const appDir = path.join(resourcesDir, 'app');
    files = listDir(appDir);
    readText = (p) => fs.readFileSync(path.join(appDir, p), 'utf8');
  }
  const unpacked = fs.existsSync(unpackedRoot) ? listDir(unpackedRoot) : new Set();
  const backendDir = path.join(resourcesDir, 'ai-backend');
  const resourceNames = fs.existsSync(backendDir) ? fs.readdirSync(backendDir) : [];
  const problems = checkPackagedApp({ files, unpacked, readText, resourceNames });
  if (problems.length) {
    for (const p of problems) console.error(`[check-packaged] ${p}`);
    return 1;
  }
  console.log(`[check-packaged] OK: ${files.size} packaged files, ${unpacked.size} unpacked.`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv[2]));

module.exports = { checkPackagedApp, normalize };
