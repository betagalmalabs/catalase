// Catalase — release version consistency check.
//
// One release number lives in three places that must agree, or the app and
// its own backend disagree about what build they are (main/aiBackend.js
// replaces a backend whose /health version differs from app.getVersion()),
// or the auto-updater never finds the release:
//
//   1. apps/desktop/package.json  "version"      (machine version, strict semver)
//   2. packages/ai-backend/main.py BACKEND_VERSION
//   3. the git tag that triggers the release, which must be "v" + version
//
// Usage:  node scripts/check-version-sync.js [tag]
// The tag is taken from argv[2], then GITHUB_REF_NAME when it looks like a
// tag; with no tag only (1) and (2) are compared. Exits 1 on any mismatch.
//
// Why "0.0.1-alpha" and not "0.0.01-Alpha": semver forbids leading zeros in
// numeric parts and electron-builder / electron-updater both parse the
// version with it, so "0.0.01" aborts the build. The human-facing label
// "0.0.01-Alpha" lives in package.json's "releaseLabel" and is only used
// for display (About panel, GitHub release title).
const fs = require('node:fs');
const path = require('node:path');

// Catalase's stricter form of SemVer: pre-release must be alpha|beta|rc plus a
// counter (0.0.6-alpha.2); see main/releaseChannel.js and release/VERSIONING.md.
const { VERSION: SEMVER } = require('../main/releaseChannel.js');

function readVersions() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const py = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'packages', 'ai-backend', 'main.py'), 'utf8');
  const m = py.match(/^BACKEND_VERSION\s*=\s*"([^"]+)"/m);
  return { pkg, backend: m ? m[1] : null };
}

// The release workflow and the install guide must take the display label
// from package.json instead of carrying their own copy of the number.
function readLabelProblems(label, root = path.join(__dirname, '..', '..', '..')) {
  const problems = [];
  const workflow = path.join(root, '.github', 'workflows', 'release.yml');
  if (!fs.existsSync(workflow)) {
    problems.push('.github/workflows/release.yml not found, so its release title cannot be checked.');
  } else {
    // Comments (whole-line or after whitespace) may mention a version in
    // prose; only real YAML counts.
    const text = fs.readFileSync(workflow, 'utf8').split(/\r?\n/)
      .filter((line) => !/^\s*#/.test(line))
      .map((line) => line.replace(/\s#.*$/, ''))
      .join('\n');
    const literal = text.match(/Catalase\s+\d+\.\d+\.\d+[-\w.]*/);
    if (literal) problems.push(`release.yml hard-codes "${literal[0]}"; use needs.check.outputs.label (from package.json "releaseLabel").`);
  }
  const guide = path.join(root, 'docs', 'INSTALLING.md');
  if (!fs.existsSync(guide)) problems.push('docs/INSTALLING.md not found, so its "Current release" line cannot be checked.');
  else if (label && !fs.readFileSync(guide, 'utf8').includes(label)) {
    problems.push(`docs/INSTALLING.md does not mention the release label "${label}"; update "Current release".`);
  }
  return problems;
}

function check(tagArg) {
  const problems = [];
  const { pkg, backend } = readVersions();
  if (!SEMVER.test(pkg.version)) problems.push(`package.json version "${pkg.version}" is not a valid Catalase version (MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH-alpha|beta|rc.N; no leading zeros, no +build).`);
  if (backend === null) problems.push('BACKEND_VERSION not found in packages/ai-backend/main.py.');
  else if (backend !== pkg.version) problems.push(`BACKEND_VERSION "${backend}" does not equal package.json version "${pkg.version}".`);
  if (!pkg.releaseLabel) problems.push('package.json has no "releaseLabel".');
  problems.push(...readLabelProblems(pkg.releaseLabel));
  const tag = tagArg || (/^v\d/.test(process.env.GITHUB_REF_NAME || '') ? process.env.GITHUB_REF_NAME : '');
  if (tag && tag !== `v${pkg.version}`) problems.push(`tag "${tag}" does not equal "v${pkg.version}" (electron-updater looks for exactly that tag).`);
  return { problems, version: pkg.version, label: pkg.releaseLabel, backend, tag };
}

if (require.main === module) {
  const r = check(process.argv[2]);
  if (r.problems.length) {
    for (const p of r.problems) console.error(`[check-version] ${p}`);
    process.exit(1);
  }
  console.log(`[check-version] OK: ${r.version} (label ${r.label})${r.tag ? `, tag ${r.tag}` : ''}`);
}

module.exports = { check, readLabelProblems, SEMVER };
