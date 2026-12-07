// Catalase -- release file name convention, and the check that enforces it.
//
//   Catalase-<version>-<os>-<arch>[-<variant>].<ext>
//
//   <version>  package.json version, e.g. 1.0.0-alpha.7 (never the display label, never +BUILD)
//   <os>       win | mac | linux
//   <arch>     x64 | arm64   (never amd64 / x86_64 / universal)
//   <variant>  Windows only: setup (NSIS installer) | portable (single-file exe)
//   <ext>      win: exe   mac: dmg, zip   linux: AppImage, deb, rpm   (+ .blockmap on exe/zip/AppImage)
//
//   Catalase-1.0.0-alpha.7-win-x64-setup.exe
//   Catalase-1.0.0-alpha.7-win-x64-portable.exe
//   Catalase-1.0.0-alpha.7-mac-arm64.dmg
//   Catalase-1.0.0-alpha.7-linux-x64.AppImage / .deb / .rpm
//
// Update feeds (alpha.yml, alpha-linux.yml, latest.yml ...) are not release files; they are named by channel.
//
// Usage:
//   node scripts/artifact-names.js                       check electron-builder.config.js produces conforming names
//   node scripts/artifact-names.js <dir> [--version V]   also check every release file in <dir> (and that none is missing)
// Exits 1 on any problem. Run by the release workflow after each build and before publishing, by
// release/publish-r2.sh (so a manual Mac release is held to the same rule), and by `npm run check:names`.
const fs = require('node:fs');
const path = require('node:path');
const { VERSION } = require('../main/releaseChannel.js');

const OS_EXT = { win: ['exe'], mac: ['dmg', 'zip'], linux: ['AppImage', 'deb', 'rpm'] };
const VARIANTS = { win: { exe: ['setup', 'portable'] } };
const RELEASE_EXT = new Set(Object.values(OS_EXT).flat());
const NAME_RE = /^Catalase-(.+?)-(win|mac|linux)-(x64|arm64)(?:-(setup|portable))?\.(exe|dmg|zip|AppImage|deb|rpm)(\.blockmap)?$/;

// Returns { os, arch, variant, ext, version, blockmap } or { error }.
function parse(name) {
  const m = NAME_RE.exec(name);
  if (!m) return { error: 'does not match Catalase-<version>-<os>-<arch>[-setup|-portable].<ext>' };
  const [, version, os, arch, variant, ext, blockmap] = m;
  if (!VERSION.test(version)) return { error: `"${version}" is not a Catalase version (1.0.0-alpha.7)` };
  if (!OS_EXT[os].includes(ext)) return { error: `.${ext} is not a ${os} package` };
  if (blockmap && ext !== 'exe' && ext !== 'zip' && ext !== 'AppImage' && ext !== 'dmg') return { error: `.${ext} has no blockmap` };
  const allowed = (VARIANTS[os] && VARIANTS[os][ext]) || [];
  if (allowed.length && !variant) return { error: `Windows .exe needs -${allowed.join(' or -')}` };
  if (!allowed.length && variant) return { error: `-${variant} only applies to Windows .exe` };
  return { version, os, arch, variant: variant || null, ext, blockmap: !!blockmap };
}

// What a release directory must contain for the given OS list: at least one release file; and when a
// version is given, every file carries it.
function checkDir(dir, version) {
  const problems = [];
  const files = fs.readdirSync(dir).filter((f) => !fs.statSync(path.join(dir, f)).isDirectory());
  const release = files.filter((f) => /^catalase/i.test(f) || RELEASE_EXT.has(path.extname(f).slice(1)));
  const candidates = release.filter((f) => !/\.ya?ml$|\.json$|\.txt$|\.md$/i.test(f));
  if (!candidates.length) problems.push(`no release files found in ${dir}`);
  for (const f of candidates) {
    if (/\s/.test(f)) { problems.push(`${f}: contains a space (GitHub rewrites it to a dot and the feed 404s)`); continue; }
    const p = parse(f);
    if (p.error) { problems.push(`${f}: ${p.error}`); continue; }
    if (version && p.version !== version) problems.push(`${f}: version ${p.version} does not match ${version}`);
  }
  return problems;
}

// Expand the electron-builder name templates the way electron-builder does and check the result, so a change
// to electron-builder.config.js that breaks the convention fails here, on any machine, without a build.
function checkConfig(config) {
  const problems = [];
  const expand = (tpl, o) => tpl.replace(/\$\{(\w+)\}/g, (_, k) => (k in o ? o[k] : `\${${k}}`));
  const v = '1.0.0-alpha.7';
  const cases = [
    ['nsis', config.nsis && config.nsis.artifactName, { os: 'win', arch: 'x64', ext: 'exe' }],
    ['portable', config.portable && config.portable.artifactName, { os: 'win', arch: 'x64', ext: 'exe' }],
    ...['dmg', 'zip'].flatMap((ext) => ['arm64', 'x64'].map((arch) => [`mac ${arch}`, (config.mac && config.mac.artifactName) || config.artifactName, { os: 'mac', arch, ext }])),
    // electron-builder expands ${arch} to x86_64 (AppImage, rpm) and amd64 (deb); the convention says x64, so these
    // three templates must not use ${arch}. Expanded here with the arch each would really substitute.
    ['AppImage', (config.appImage && config.appImage.artifactName) || config.artifactName, { os: 'linux', arch: 'x86_64', ext: 'AppImage' }],
    ['deb', (config.deb && config.deb.artifactName) || config.artifactName, { os: 'linux', arch: 'amd64', ext: 'deb' }],
    ['rpm', (config.rpm && config.rpm.artifactName) || config.artifactName, { os: 'linux', arch: 'x86_64', ext: 'rpm' }],
  ];
  for (const [label, tpl, o] of cases) {
    if (!tpl) { problems.push(`electron-builder.config.js: no artifactName for ${label}`); continue; }
    const name = expand(tpl, { version: v, ...o });
    const p = parse(name);
    if (p.error) problems.push(`electron-builder.config.js (${label}): "${name}" ${p.error}`);
    else {
      const suffix = p.variant ? `-${p.variant}` : '';
      const want = `Catalase-${v}-${p.os}-${p.arch}${suffix}.${p.ext}`;
      if (want !== name) problems.push(`electron-builder.config.js (${label}): "${name}" is not canonical (${want})`);
    }
  }
  return problems;
}

module.exports = { NAME_RE, parse, checkDir, checkConfig };

if (require.main === module) {
  const args = process.argv.slice(2);
  const vi = args.indexOf('--version');
  const version = vi >= 0 ? args.splice(vi, 2)[1] : null;
  const dir = args[0];
  const problems = checkConfig(require('../electron-builder.config.js'));
  if (dir) problems.push(...checkDir(dir, version));
  if (problems.length) { console.error('Release file names break the convention:\n  ' + problems.join('\n  ')); process.exit(1); }
  console.log(dir ? `Release file names OK (${dir}).` : 'Release file name templates OK.');
}
