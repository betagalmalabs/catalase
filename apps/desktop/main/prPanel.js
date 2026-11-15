// Catalase — Pull Request creation (T3 Code-inspired parity item,
// 2026-09-13: "auto-generates PR titles, bodies, and changelogs from agent
// threads... one-button commit, push, and PR creation without terminal
// interaction"). The AI-generated title/body/changelog text comes from
// ai-backend's /git/generate-pr-description (a pure text-generation call,
// fully real and testable without external credentials). Actually
// PUBLISHING a PR needs either the `gh` CLI or a real GitHub token —
// neither is available in this dev environment, so this module is real,
// production code but has NOT been end-to-end verified against a live
// GitHub repo. Every failure path (gh not installed, not authenticated,
// no remote, push rejected) is handled explicitly rather than assumed away,
// so a user hitting one of these gets a clear, actionable message instead
// of a silent hang or a generic crash.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const execFileAsync = promisify(execFile);

const gitPanel = require('./gitPanel.js');
const { runGit } = require('./workspace.js');

// Same restricted-PATH problem workspace.js's runGit solves for git: an app
// launched from the Start menu can inherit a PATH without gh on it, though
// gh is installed. Bare 'gh' first, then the installers' default locations
// (the MSI installs per machine, winget/scoop-style per user), cached once
// one answers.
let cachedGhBinary = null;

function ghBinaryCandidates() {
  const candidates = ['gh'];
  if (process.platform !== 'win32') return candidates;
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
    if (base) candidates.push(path.join(base, 'GitHub CLI', 'gh.exe'));
  }
  return candidates;
}

// The cached binary is re-probed on every PR attempt (one `gh --version`,
// next to a push and a PR request that take seconds anyway): gh uninstalled
// or moved while the app runs would otherwise fail the next call with an
// ENOENT that describePrError() can only read as "the folder is gone".
async function resolveGhBinary() {
  if (cachedGhBinary) {
    try {
      await execFileAsync(cachedGhBinary, ['--version'], { timeout: 5000 });
      return cachedGhBinary;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      cachedGhBinary = null; // gone: search the candidates again
    }
  }
  let lastErr;
  for (const candidate of ghBinaryCandidates()) {
    if (candidate !== 'gh' && !fs.existsSync(candidate)) continue;
    try {
      await execFileAsync(candidate, ['--version'], { timeout: 5000 });
      cachedGhBinary = candidate;
      return candidate;
    } catch (err) {
      lastErr = err;
      if (err.code !== 'ENOENT') throw err; // found but broken: report that, not "not installed"
    }
  }
  throw lastErr;
}

// ENOENT means "gh is not installed" only for the --version probe in
// resolveGhBinary(). Every later call runs with cwd = the workspace, where
// ENOENT instead means that folder is gone -- and git calls go through
// runGit, so their failures never land here at all.
function describePrError(err, hint, { ghProbe = false, step = null } = {}) {
  const stderr = (err.stderr || '').toString();
  const timedOut = Boolean(err.killed && err.code == null);
  if (err.code === 'ENOENT') {
    if (!ghProbe) {
      return { code: 'WORKSPACE_UNREADABLE', message: 'This folder does not exist or is not accessible.', hint: 'Reopen the folder from Catalase, or check that the path still exists.' };
    }
    return { code: 'GH_CLI_NOT_INSTALLED', message: 'GitHub CLI (gh) is not installed.', hint: 'Install it from https://cli.github.com and run `gh auth login`, then try again.' };
  }
  // The `gh --version` probe hit its timeout (execFile kills it: `killed`
  // set, no exit code). Typically a first run being scanned by antivirus;
  // the raw "Command failed: gh --version" said nothing useful.
  if (ghProbe && timedOut) {
    return { code: 'GH_CLI_NOT_RESPONDING', message: 'GitHub CLI (gh) did not respond.', hint: 'Try again in a moment. If it keeps happening, run `gh --version` in a terminal to check it works.' };
  }
  // `gh auth status` checks the token with GitHub, so a slow network (VPN,
  // proxy) can run it out of time while the user is in fact logged in.
  if (step === 'auth' && timedOut) {
    return { code: 'GH_AUTH_CHECK_TIMEOUT', message: 'Could not reach GitHub to check your GitHub CLI login.', hint: 'Check your network connection, then try again. `gh auth status` in a terminal shows the same check.' };
  }
  // Stopped after the request may already have reached GitHub: say so,
  // rather than inviting a retry that would open a duplicate PR.
  if (step === 'create' && timedOut) {
    return { code: 'PR_CREATE_TIMEOUT', message: 'GitHub did not answer in time, so it is unknown whether the pull request was created.', hint: 'Push succeeded. Check the repository\'s pull requests on GitHub (or run `gh pr view`) before trying again.' };
  }
  if (/not logged into any github hosts|gh auth login/i.test(stderr)) {
    return { code: 'GH_NOT_AUTHENTICATED', message: 'Not logged in to GitHub CLI.', hint: 'Run `gh auth login` in a terminal, then try again.' };
  }
  if (/no such remote|remote origin already exists|fatal: 'origin'/i.test(stderr)) {
    return { code: 'NO_REMOTE', message: 'No GitHub remote is configured for this repository.', hint: 'Add a GitHub remote (git remote add origin <url>) first.' };
  }
  // Not err.message when it is execFile's "Command failed: <command line>":
  // for `gh pr create` that line carries the whole title and body.
  const firstStderrLine = stderr.split('\n').map((l) => l.trim()).find(Boolean);
  const errMessage = err.message && !/^Command failed:/.test(err.message) ? err.message : null;
  return { code: 'PR_CREATE_FAILED', message: firstStderrLine || errMessage || 'Pull request creation failed.', hint };
}

/**
 * Pushes the current branch, then creates a real PR via the `gh` CLI.
 * Returns { url } on success or { error } on failure — never throws, same
 * calling convention as every other gitPanel.js function this app already
 * has, so main.js's IPC handlers can use the same pass-through pattern.
 */
async function createPullRequest(workspaceRoot, { title, body, baseBranch } = {}) {
  if (!title || !title.trim()) {
    return { error: { code: 'EMPTY_TITLE', message: 'PR title cannot be empty.', hint: 'Generate or type a title first.' } };
  }

  const branchResult = await gitPanel.getCurrentBranch(workspaceRoot);
  if (branchResult.error) return { error: branchResult.error };
  if (!branchResult.branch) {
    return { error: { code: 'DETACHED_HEAD', message: 'Not on a branch (detached HEAD).', hint: 'Check out or create a branch first.' } };
  }

  // Preflight gh/remote checks BEFORE pushing -- previously push ran first,
  // so a missing gh CLI / unauthenticated session / no-remote repo surfaced
  // as gitPanel.js's generic push-error mapping (no NO_REMOTE-equivalent
  // branch there) instead of the friendly, PR-flow-specific messages below,
  // and in the no-remote case nothing had actually been pushed yet anyway.
  let gh;
  try {
    gh = await resolveGhBinary();
  } catch (err) {
    return { error: describePrError(err, undefined, { ghProbe: true }) };
  }
  try {
    // 15 s, not 5: this one goes over the network (see describePrError).
    await execFileAsync(gh, ['auth', 'status'], { cwd: workspaceRoot, timeout: 15000 });
  } catch (err) {
    return { error: describePrError(err, 'Run `gh auth status` in a terminal to see the full output.', { step: 'auth' }) };
  }
  // Through runGit, not a bare 'git': it has the fallback for a git that
  // isn't on PATH (which used to come back here as ENOENT and be reported
  // as "GitHub CLI is not installed"), and it queues behind other git calls.
  const remoteResult = await runGit(['remote', 'get-url', 'origin'], workspaceRoot);
  if (remoteResult.error) {
    if (remoteResult.error.code === 'ENOENT') {
      return { error: { code: 'GIT_NOT_FOUND', message: 'Git could not be started.', hint: 'Install Git for Windows (or check the folder still exists), then try again.' } };
    }
    return { error: describePrError({ code: remoteResult.error.code, message: remoteResult.error.message, stderr: remoteResult.stderr }) };
  }

  const pushResult = await gitPanel.push(workspaceRoot, { branch: branchResult.branch });
  if (pushResult.error) return { error: pushResult.error };

  const args = ['pr', 'create', '--title', title, '--body', body || ''];
  if (baseBranch) args.push('--base', baseBranch);

  try {
    const { stdout } = await execFileAsync(gh, args, { cwd: workspaceRoot, timeout: 30000 });
    const url = stdout.trim().split('\n').pop();
    return { url };
  } catch (err) {
    return { error: describePrError(err, 'Push succeeded; only PR creation failed — your branch is safely on the remote.', { step: 'create' }) };
  }
}

module.exports = { createPullRequest, describePrError };
