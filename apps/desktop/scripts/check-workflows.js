// Catalase — workflow hardening check.
//
//   node scripts/check-workflows.js [repo-root]
//
// A release workflow holds signing keys and bucket tokens, so three things are
// enforced for every file in .github/workflows, and CI fails on a break:
//
//   1. Every third-party action is pinned to a full 40-character commit SHA
//      (a tag such as @v4 can be moved to different code after review; a SHA cannot).
//      Local actions (./...) and docker:// references are not checked here.
//   2. The workflow declares a top-level `permissions:` block, so the token
//      defaults to what the workflow says rather than to the repository setting.
//   3. Every actions/checkout step sets `persist-credentials: false`, so the
//      checkout token is not left in .git/config for later steps to read.
//
// Dependabot (.github/dependabot.yml) proposes the SHA bumps; see docs/RELEASING.md.
const fs = require('node:fs');
const path = require('node:path');

const SHA = /^[0-9a-f]{40}$/;

function stripComment(line) {
  // A "#" starts a comment at the start of a value or after whitespace; the pinned
  // form is "uses: owner/repo@<sha> # v1.2.3".
  return line.replace(/(^|\s)#.*$/, '');
}

function indentOf(line) { return line.match(/^\s*/)[0].length; }

// Index of the "- " line that opens the step containing line i, and its indent.
function stepStart(lines, i) {
  const own = lines[i].match(/^(\s*)-\s/);
  if (own) return { index: i, indent: own[1].length };
  const keyIndent = indentOf(lines[i]);
  for (let j = i - 1; j >= 0; j--) {
    const m = lines[j].match(/^(\s*)-\s/);
    if (m && m[1].length < keyIndent) return { index: j, indent: m[1].length };
  }
  return { index: i, indent: keyIndent };
}

function checkFile(file, text) {
  const problems = [];
  const name = path.basename(file);
  const lines = text.split(/\r?\n/);

  if (!lines.some((l) => /^permissions:/.test(stripComment(l)))) {
    problems.push(`${name}: no top-level "permissions:" block (add "permissions: contents: read" and widen per job).`);
  }

  lines.forEach((raw, i) => {
    const line = stripComment(raw);
    const m = line.match(/^\s*(?:-\s+)?uses:\s*['"]?([^'"\s]+)['"]?\s*$/);
    if (!m) return;
    const ref = m[1];
    if (ref.startsWith('./') || ref.startsWith('docker://')) return;
    const at = ref.lastIndexOf('@');
    const sha = at >= 0 ? ref.slice(at + 1) : '';
    if (!SHA.test(sha)) {
      problems.push(`${name}:${i + 1}: "${ref}" is not pinned to a full commit SHA.`);
    }
    if (/^actions\/checkout@/.test(ref)) {
      // Scan the step that holds this checkout, up to the next step or the end of the job.
      const start = stepStart(lines, i);
      let ok = false;
      for (let j = start.index + 1; j < lines.length; j++) {
        const l = stripComment(lines[j]);
        if (!l.trim()) continue;
        if (indentOf(l) <= start.indent) break;
        if (/^\s*persist-credentials:\s*['"]?false['"]?\s*$/.test(l)) { ok = true; break; }
      }
      if (!ok) problems.push(`${name}:${i + 1}: actions/checkout does not set "persist-credentials: false".`);
    }
  });
  return problems;
}

function check(root = path.join(__dirname, '..', '..', '..')) {
  const dir = path.join(root, '.github', 'workflows');
  if (!fs.existsSync(dir)) return [`${dir} not found.`];
  const problems = [];
  for (const f of fs.readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(f)) continue;
    problems.push(...checkFile(path.join(dir, f), fs.readFileSync(path.join(dir, f), 'utf8')));
  }
  return problems;
}

module.exports = { check, checkFile };

if (require.main === module) {
  const problems = check(process.argv[2]);
  if (problems.length) {
    console.error('Workflow hardening rules broken:\n  ' + problems.join('\n  '));
    process.exit(1);
  }
  console.log('Workflows OK: actions pinned to SHAs, permissions declared, checkout keeps no credentials.');
}
