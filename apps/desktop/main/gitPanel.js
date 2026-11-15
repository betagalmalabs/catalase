// Catalase — Git panel plumbing (stage/unstage/discard/commit/diff/branch).
// A UI built on top of plain `git` via execFile, per TODO.md's "not a native
// SCM panel (there isn't one)" — this is real git, not a reimplementation
// (no isomorphic-git/simple-git dependency; the system git binary is the
// only thing that has to agree with what the user sees in a terminal).
const fs = require('node:fs');
const path = require('node:path');
const { runGit, getGitStatusEntries } = require('./workspace.js');

function describeGitError(result, fallbackMessage) {
  // Match against BOTH streams: git splits its failure messages across them
  // (e.g. "not a git repository" -> stderr, but "nothing to commit" -> stdout).
  // Testing stderr alone silently made the NOTHING_TO_COMMIT branch below
  // dead code -- it could never match on the very failure it exists for.
  if (result.error?.timedOut) {
    return { code: 'GIT_TIMEOUT', message: 'Git took too long to respond and was stopped.', hint: 'If this was a push, git may be waiting for credentials. Push once from a terminal to save them, then retry.' };
  }
  const stderr = (result.stderr || result.error?.message || '').trim();
  const combined = [stderr, (result.stdout || '').trim()].filter(Boolean).join('\n');
  if (/terminal prompts disabled|could not read Username/i.test(combined)) {
    return { code: 'GIT_CREDENTIALS_REQUIRED', message: 'Git needs credentials for this remote.', hint: 'Push once from a terminal (or set up a credential helper) so git can save them, then retry.' };
  }
  if (/not a git repository/i.test(combined)) {
    return { code: 'NOT_A_GIT_REPO', message: 'This folder is not a git repository.', hint: 'Run `git init` in the workspace root, or open a different folder.' };
  }
  // git has three distinct wordings for "you asked me to commit but there is
  // nothing staged", depending on what else is in the tree -- all on stdout,
  // all exit 1. Missing any one of them drops the user back to a raw
  // "Command failed: git commit ..." dump:
  //   clean tree          -> "nothing to commit, working tree clean"
  //   tracked edits only  -> "no changes added to commit"
  //   untracked files only-> "nothing added to commit but untracked files present"
  if (/nothing to commit|no changes added to commit|nothing added to commit/i.test(combined)) {
    return { code: 'NOTHING_TO_COMMIT', message: 'There are no staged changes to commit.', hint: 'Stage at least one file first.' };
  }
  if (/Please tell me who you are|user\.email/i.test(combined)) {
    return { code: 'GIT_IDENTITY_MISSING', message: 'Git user.name/user.email is not configured.', hint: 'Run `git config user.name` / `git config user.email` in a terminal, then retry.' };
  }
  // "spawn git ENOENT" is Node's error when the binary itself is missing —
  // the cwd is irrelevant. Split from the cwd-ENOENT case so the user gets
  // a precise, actionable message instead of a confusing workspace error.
  // workspace.js already probes fallback install locations on the first hit,
  // so if this still fires, git genuinely isn't found anywhere.
  if (/spawn git ENOENT/i.test(combined)) {
    return { code: 'GIT_NOT_FOUND', message: 'Git is not installed or not on PATH.', hint: 'Install Git for Windows from git-scm.com and restart Catalase.' };
  }
  // Remaining ENOENT: cwd problem that slipped past requireRoot's fs.access
  // check (e.g. a race between the check and the spawn, or a Windows quirk).
  if (/ENOENT/i.test(combined)) {
    return { code: 'WORKSPACE_UNREADABLE', message: 'The workspace folder cannot be reached.', hint: 'Check that the folder still exists and is accessible, then reopen it.' };
  }
  // A bare repository has no working tree, so every worktree git command
  // fails with this stderr — map it instead of dumping the raw fatal line
  // (#679/#684, same sweep area).
  if (/must be run in a work tree/i.test(combined)) {
    return { code: 'BARE_REPOSITORY', message: 'This is a bare repository (it has no working tree).', hint: 'Open the folder that contains the checked-out files instead.' };
  }
  // combined, not stderr: an error reported only on stdout would otherwise
  // surface as a blank message with no explanation of what went wrong.
  return { code: 'GIT_ERROR', message: combined || fallbackMessage, hint: 'Check the ai-backend/terminal for the full git output.' };
}

// Entries come from workspace.js's getGitStatusEntries(), the same parser
// the tree overlay uses: -z output (no quoting of unusual names) with paths
// made relative to the open folder rather than the repository root.
function groupStatusEntries(entries, workspaceRoot) {
  const staged = [];
  const unstaged = [];
  const untracked = [];
  for (const { code, relPath } of entries) {
    const indexCode = code[0];
    const worktreeCode = code[1];
    const absPath = path.join(workspaceRoot, relPath);
    const entry = { path: absPath, relPath, code };

    if (indexCode === '?' && worktreeCode === '?') {
      untracked.push(entry);
      continue;
    }
    if (indexCode !== ' ' && indexCode !== '?') {
      staged.push(entry);
    }
    if (worktreeCode !== ' ' && worktreeCode !== '?') {
      unstaged.push(entry);
    }
  }
  return { staged, unstaged, untracked };
}

async function requireRoot(workspaceRoot) {
  if (!workspaceRoot) {
    return { code: 'NO_WORKSPACE', message: 'No folder is open.', hint: 'Use Open Folder first.' };
  }
  // Probe the folder before spawning git so each failure scenario gets its
  // own precise message rather than the generic ENOENT from execFile.
  // Covers: folder deleted mid-session, network drive offline, permissions
  // revoked, broken symlink target (fs.access follows symlinks on all platforms).
  try {
    await fs.promises.access(workspaceRoot, fs.constants.F_OK | fs.constants.R_OK);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { code: 'WORKSPACE_GONE', message: 'The workspace folder no longer exists.', hint: 'The folder may have been moved or deleted. Open a different folder.' };
    }
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      return { code: 'WORKSPACE_NO_PERMISSION', message: 'Catalase does not have permission to read this folder.', hint: 'Check the folder permissions or run Catalase as a user with read access.' };
    }
    // Offline network drive, unreachable UNC path, or any other OS-level failure.
    return { code: 'WORKSPACE_UNREADABLE', message: `The workspace folder is not accessible (${err.code || 'unknown error'}).`, hint: 'Check that the drive or network share is connected, then reopen the folder.' };
  }
  return null;
}

// Branch and remote names reach these handlers from the renderer and end up
// as bare git arguments -- a value starting with '-' would be parsed as an
// option (e.g. remote "--receive-pack=<cmd>" on `git push` runs <cmd>).
// Every name is checked here before use, and positional arguments are put
// after `--` wherever the git subcommand supports it.
function invalidNameError(kind, name) {
  return { code: 'INVALID_GIT_NAME', message: `Invalid ${kind} name '${name}'.`, hint: `A ${kind} name can't start with '-' or contain spaces, '..', '~', '^', ':' or '\\'.` };
}

async function validateBranchName(workspaceRoot, branch) {
  if (typeof branch !== 'string' || !branch || branch.startsWith('-')) return invalidNameError('branch', branch);
  const result = await runGit(['check-ref-format', '--branch', branch], workspaceRoot);
  if (result.error) return invalidNameError('branch', branch);
  return null;
}

// A remote must be one that is actually configured -- stricter than a
// format check, and it also rules out passing a URL or path as the remote.
async function validateRemoteName(workspaceRoot, remote) {
  if (typeof remote !== 'string' || !remote || remote.startsWith('-')) return invalidNameError('remote', remote);
  const result = await runGit(['remote'], workspaceRoot);
  if (result.error) return describeGitError(result, 'Could not list git remotes.');
  const remotes = result.stdout.split('\n').map((r) => r.trim()).filter(Boolean);
  if (!remotes.includes(remote)) {
    return { code: 'UNKNOWN_REMOTE', message: `No git remote named '${remote}'.`, hint: 'Add the remote with `git remote add`, then retry.' };
  }
  return null;
}

async function getChanges(workspaceRoot) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  const { entries, result } = await getGitStatusEntries(workspaceRoot);
  if (!entries) {
    return { error: describeGitError(result, 'Could not read git status.') };
  }
  return groupStatusEntries(entries, workspaceRoot);
}

async function getCurrentBranch(workspaceRoot) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  const result = await runGit(['branch', '--show-current'], workspaceRoot);
  if (result.error) {
    return { error: describeGitError(result, 'Could not determine current branch.') };
  }
  return { branch: result.stdout.trim() || null }; // empty = detached HEAD
}

async function listBranches(workspaceRoot) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  const result = await runGit(['branch', '--list', '--format=%(refname:short)'], workspaceRoot);
  if (result.error) {
    return { error: describeGitError(result, 'Could not list branches.') };
  }
  return { branches: result.stdout.split('\n').map((b) => b.trim()).filter(Boolean) };
}

async function checkoutBranch(workspaceRoot, branch) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  const nameError = await validateBranchName(workspaceRoot, branch);
  if (nameError) return { error: nameError };
  // Trailing `--`: `branch` is a ref, never a pathspec.
  const result = await runGit(['checkout', branch, '--'], workspaceRoot);
  if (result.error) {
    return { error: describeGitError(result, `Could not switch to branch '${branch}'.`) };
  }
  return { ok: true };
}

// Git branch-per-agent-thread (T3 Code-inspired parity item, 2026-09-13):
// each chat/agent session gets its own real git branch, isolating
// concurrent AI-driven changes from whatever the user has checked out
// manually. `git checkout -b` both creates AND switches in one call — if
// the branch already exists (re-opening a session that already has one),
// that same command fails with "already exists", so this checks first and
// treats "already exists" as a normal checkout rather than a real error;
// every other git failure (dirty working tree preventing the switch,
// invalid ref name, etc.) still surfaces as one.
async function createAndCheckoutBranch(workspaceRoot, branch) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  const nameError = await validateBranchName(workspaceRoot, branch);
  if (nameError) return { error: nameError };
  const existing = await listBranches(workspaceRoot);
  if (!existing.error && existing.branches.includes(branch)) {
    return checkoutBranch(workspaceRoot, branch);
  }
  const result = await runGit(['checkout', '-b', branch], workspaceRoot);
  if (result.error) {
    return { error: describeGitError(result, `Could not create branch '${branch}'.`) };
  }
  return { ok: true, created: true };
}

async function stageFile(workspaceRoot, relPath) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  const result = await runGit(['add', '--', relPath], workspaceRoot);
  if (result.error) return { error: describeGitError(result, `Could not stage ${relPath}.`) };
  return { ok: true };
}

// Backs the renderer's "No staged changes. Stage all and commit?" prompt.
// `add -A` (not `add .`) so deletions are staged too -- `add .` would leave a
// deleted file out and silently commit less than the user just agreed to.
// Deliberately never called automatically: committing files the user didn't
// choose is exactly the surprise this prompt exists to avoid.
async function stageAll(workspaceRoot) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  // `-- .`: with no pathspec, `add -A` stages the whole repository even when
  // the open folder is a subfolder of it -- files the Changes panel (which
  // lists only this folder) never showed would then go into the commit.
  const result = await runGit(['add', '-A', '--', '.'], workspaceRoot);
  if (result.error) return { error: describeGitError(result, 'Could not stage all changes.') };
  return { ok: true };
}

async function unstageFile(workspaceRoot, relPath) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  const result = await runGit(['restore', '--staged', '--', relPath], workspaceRoot);
  if (result.error) return { error: describeGitError(result, `Could not unstage ${relPath}.`) };
  return { ok: true };
}

// A single entry inside the open folder: not empty, not the folder itself,
// not above it, not absolute. The renderer passes these paths, so main must
// not trust them.
function isEntryPath(relPath) {
  const normalized = typeof relPath === 'string' ? path.normalize(relPath) : '';
  return !!normalized && normalized !== '.' && normalized !== `.${path.sep}` && normalized !== '..' && !normalized.startsWith(`..${path.sep}`) && !path.isAbsolute(normalized);
}

async function discardFile(workspaceRoot, relPath) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  // One entry only: "." (or "", or anything resolving to the folder itself
  // or above it) would make the restore and clean below discard every change
  // in the folder -- untracked folders included, now that clean takes -d.
  if (!isEntryPath(relPath)) {
    return { error: { code: 'INVALID_PATH', message: `Can't discard '${relPath}': pick a single file or folder inside the open folder.`, hint: 'Use Discard on an entry in the Changes list.' } };
  }
  // Confirm the path actually has a pending change before doing anything —
  // `git clean -f -- <path>` silently no-ops (exit 0) on a path that
  // doesn't match anything, which would otherwise make discardFile() lie
  // and report {ok:true} for a file that was never touched.
  const statusResult = await runGit(['status', '--porcelain', '--', relPath], workspaceRoot);
  if (statusResult.error) return { error: describeGitError(statusResult, `Could not check status of ${relPath}.`) };
  if (!statusResult.stdout.trim()) {
    return { error: { code: 'NO_CHANGES_TO_DISCARD', message: `${relPath} has no pending changes to discard.`, hint: 'It may have already been discarded or the path is wrong.' } };
  }
  // Two-step: untracked files need `clean`, tracked-modified files need
  // `restore`. Try restore first (covers the common case); if git says the
  // path is untracked, fall back to a scoped clean of just that file.
  const restoreResult = await runGit(['restore', '--', relPath], workspaceRoot);
  if (!restoreResult.error) return { ok: true };
  // An unmerged (conflicted, "UU") path is a THIRD case `restore` alone can't
  // handle: it refuses with "error: path '<x>' is unmerged" (exit 1), so we
  // fall into the clean fallback below -- but `git clean -f` only ever
  // touches untracked files. On a tracked conflicted path it silently no-ops
  // (exit 0, empty output) instead of erroring, which used to make this
  // function return {ok:true} even though nothing was discarded and the
  // conflict markers were still sitting in the file. Detect that specific
  // no-op by re-checking status before trusting a clean exit code.
  if (/is unmerged/i.test(restoreResult.stderr || '')) {
    return {
      error: {
        code: 'UNMERGED_PATH',
        message: `${relPath} has an unresolved merge conflict and can't be discarded this way.`,
        hint: 'Resolve the conflict markers manually and commit, or use `git checkout --ours/--theirs -- <file>` in a terminal.',
      },
    };
  }
  // -d: status lists an untracked folder as one entry ("?? newdir/"). Current
  // git removes a folder matched by the pathspec either way (its docs: "If a
  // <pathspec> is specified, -d is irrelevant"), but saying so explicitly
  // doesn't depend on that. Ignored files inside stay (no -x), and a nested
  // repository is left alone (it needs -ff).
  const cleanResult = await runGit(['clean', '-f', '-d', '--', relPath], workspaceRoot);
  if (cleanResult.error) return { error: describeGitError(cleanResult, `Could not discard changes to ${relPath}.`) };
  // `clean` reports success even when it matched nothing -- confirm the path
  // is actually gone from status before claiming the discard worked.
  const verifyResult = await runGit(['status', '--porcelain', '--', relPath], workspaceRoot);
  if (!verifyResult.error && verifyResult.stdout.trim()) {
    return { error: { code: 'DISCARD_NO_OP', message: `Could not discard changes to ${relPath}.`, hint: 'The file still has pending changes after the discard attempt.' } };
  }
  return { ok: true };
}

async function getDiff(workspaceRoot, relPath, { staged } = {}) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  // The untracked fallback below runs `git diff --no-index`, which reads
  // any file on disk it is given -- so the path must be an entry inside the
  // open folder, or a renderer could read ~/.ssh/id_rsa through it.
  if (!isEntryPath(relPath)) {
    return { error: { code: 'INVALID_PATH', message: `Can't diff '${relPath}': pick a file inside the open folder.`, hint: 'Open the diff from an entry in the Changes list.' } };
  }
  const args = staged ? ['diff', '--staged', '--', relPath] : ['diff', '--', relPath];
  const result = await runGit(args, workspaceRoot);
  if (result.error) return { error: describeGitError(result, `Could not diff ${relPath}.`) };
  if (result.stdout.trim()) return { diff: result.stdout };
  // Untracked files produce no `git diff` output at all — show the raw
  // content as an all-additions diff instead of a confusing blank panel.
  const catResult = await runGit(['diff', '--no-index', '--', '/dev/null', relPath], workspaceRoot);
  return { diff: catResult.stdout || '' };
}

async function getStagedDiff(workspaceRoot) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  // No path filter — the full staged diff across every staged file, for
  // AI commit-message generation (a single file's diff isn't enough
  // context for a message describing the whole change).
  const result = await runGit(['diff', '--staged'], workspaceRoot);
  if (result.error) return { error: describeGitError(result, 'Could not read the staged diff.') };
  return { diff: result.stdout };
}

// A commit takes the whole index, but when the open folder is a subfolder of
// the repository the Changes panel lists only that folder. Anything staged
// outside it (from a terminal, or another tool) would be committed without
// ever being shown, so refuse and name it instead. `git commit -- .` can't
// be used to scope the commit: with a pathspec, commit takes the working-tree
// version of those paths, unstaged edits included.
//
// --no-renames: a file moved from outside the folder into it is otherwise
// reported once, as a rename to its new (inside) path, hiding that the
// commit deletes the outside original. --no-relative: with diff.relative set
// in the user's config, git would drop outside paths from both lists, and
// the check would pass without seeing them.
//
// --no-relative only exists from git 2.28, and so does diff.relative. An
// older git rejects the flag; without this fallback both diffs would fail
// and the check would quietly let every commit through.
//
// git rejects an unknown diff option with its usage text and exit code 129,
// without naming the option, so the error text can't say whether the flag
// was the problem (and the error message always contains it, as part of the
// command line). The flag is only given up when git fails with 129 and the
// same diff then succeeds without it. Any other failure -- not a repository,
// a timeout, a locked index -- leaves it on: dropping it for the rest of the
// session would blind the check in every repo with diff.relative set.
let gitSupportsNoRelative = true;

async function stagedDiffNames(workspaceRoot, pathspec) {
  const base = ['diff', '--cached', '--name-only', '-z', '--no-renames'];
  const tail = pathspec ? ['--', pathspec] : [];
  if (!gitSupportsNoRelative) return runGit([...base, ...tail], workspaceRoot);
  const result = await runGit([...base, '--no-relative', ...tail], workspaceRoot);
  if (!result.error || result.error.code !== 129) return result;
  const retry = await runGit([...base, ...tail], workspaceRoot);
  if (!retry.error) gitSupportsNoRelative = false;
  return retry;
}

async function stagedOutsideFolderError(workspaceRoot) {
  const all = await stagedDiffNames(workspaceRoot, null);
  if (all.error) return null; // let the commit itself report the problem
  const inside = await stagedDiffNames(workspaceRoot, '.');
  if (inside.error) return null;
  const insideSet = new Set(inside.stdout.split('\0').filter(Boolean));
  const outside = all.stdout.split('\0').filter((p) => p && !insideSet.has(p));
  if (outside.length === 0) return null;
  const shown = outside.slice(0, 5).join(', ') + (outside.length > 5 ? ` and ${outside.length - 5} more` : '');
  return {
    code: 'STAGED_OUTSIDE_FOLDER',
    message: `Files outside the open folder are staged and would be included in this commit: ${shown}.`,
    hint: 'Unstage them (git restore --staged <path>) or commit from the repository root.',
  };
}

async function commit(workspaceRoot, message) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  if (!message || !message.trim()) {
    return { error: { code: 'EMPTY_COMMIT_MESSAGE', message: 'Commit message cannot be empty.', hint: 'Enter a commit message before committing.' } };
  }
  const outsideError = await stagedOutsideFolderError(workspaceRoot);
  if (outsideError) return { error: outsideError };
  const result = await runGit(['commit', '-m', message], workspaceRoot);
  if (result.error) return { error: describeGitError(result, 'Commit failed.') };
  return { ok: true, output: result.stdout };
}

// Real `git push`, needed for the PR-auto-generation flow (a PR can't exist
// until the branch is actually on the remote). `-u` sets upstream tracking
// on first push of a new branch so a later push from the same branch
// doesn't need the remote/branch names repeated. Genuinely untestable
// end-to-end without a real remote configured — errors are surfaced
// through the same describeGitError() path as every other git operation
// here (e.g. no remote configured, auth failure, non-fast-forward reject)
// rather than swallowed, so the caller sees the real reason rather than a
// generic failure.
async function push(workspaceRoot, { remote = 'origin', branch, setUpstream = true } = {}) {
  const rootError = await requireRoot(workspaceRoot);
  if (rootError) return { error: rootError };
  const remoteError = await validateRemoteName(workspaceRoot, remote);
  if (remoteError) return { error: remoteError };
  if (branch) {
    const nameError = await validateBranchName(workspaceRoot, branch);
    if (nameError) return { error: nameError };
  }
  const args = ['push'];
  if (setUpstream) args.push('-u');
  args.push('--', remote);
  if (branch) args.push(branch);
  // A push talks to the network (and may wait on a GUI credential helper),
  // so it gets a longer limit than runGit's local-command default.
  const result = await runGit(args, workspaceRoot, { timeout: 5 * 60 * 1000 });
  if (result.error) return { error: describeGitError(result, 'Push failed.') };
  return { ok: true, output: result.stdout || result.stderr };
}

module.exports = {
  getChanges,
  getCurrentBranch,
  listBranches,
  checkoutBranch,
  createAndCheckoutBranch,
  push,
  stageFile,
  stageAll,
  unstageFile,
  discardFile,
  getDiff,
  getStagedDiff,
  commit,
};
