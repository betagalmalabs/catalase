// Catalase — workspace (open-folder) + file tree + git status.
// Directory reads happen in the main process (spec Section 9: file tree
// component is main-process fs + IPC to renderer, not renderer-side fs
// access — contextIsolation keeps nodeIntegration off in the renderer).
const { dialog } = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const preferencesStore = require('./preferencesStore.js');

// REAL BUG FOUND & FIXED (2026-09-14, found via the 780-sweep's Cross-
// cutting/Scale area): '.catalase' -- the app's own per-workspace metadata
// folder (VCM snapshots, PMP decision logs) -- was never in this ignore
// list, so it rendered in the user-facing file tree exactly like any real
// project folder, and its leading '.' made it sort FIRST alphabetically,
// ahead of the user's actual files. Internal app state has no reason to be
// user-visible in the Explorer.
const IGNORED_DIR_NAMES = new Set(['node_modules', '.git', '__pycache__', '.venv', 'dist', 'build', '.catalase']);
const MAX_ENTRIES = 5000; // guard against runaway reads on huge/misclicked roots

let currentWorkspaceRoot = null;

function getWorkspaceRoot() {
  return currentWorkspaceRoot;
}

// Programmatic root assignment (CLI argument / automation) — same state the
// native dialog's pickWorkspaceFolder mutates, minus the dialog. Callers
// must pass an existing directory; anything else is rejected rather than
// silently leaving the app in a half-open state.
function setWorkspaceRoot(root) {
  const stat = require('node:fs').statSync(root);
  if (!stat.isDirectory()) {
    return { ok: false, error: { code: 'NOT_A_DIRECTORY', message: `Not a folder: ${root}` } };
  }
  currentWorkspaceRoot = path.resolve(root);
  rememberLastOpenedRoot(currentWorkspaceRoot);
  return { ok: true, root: currentWorkspaceRoot };
}

async function pickWorkspaceFolder() {
  const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  currentWorkspaceRoot = result.filePaths[0];
  rememberLastOpenedRoot(currentWorkspaceRoot);
  return currentWorkspaceRoot;
}

// Persisted so the app can reopen the same folder on next launch instead of
// always starting at the picker (real, repeatedly-reported friction: "why
// do I have to keep selecting folder?" -- currentWorkspaceRoot above was
// only ever an in-memory variable, reset to null on every restart, with no
// persistence at all). Best-effort: a write failure here must not block the
// folder actually opening.
function rememberLastOpenedRoot(root) {
  try {
    preferencesStore.setSection('workspace', { lastOpenedRoot: root });
  } catch {
    // Non-fatal -- next launch just falls back to the folder picker.
  }
}

// Read back on startup (main.js's app.whenReady). Validates the folder
// still exists rather than handing back a stale path that would just fail
// the first readDir -- a moved/deleted folder should fall back to the
// picker, not surface a confusing error before the user has done anything.
function getLastOpenedRoot() {
  const { lastOpenedRoot } = preferencesStore.getAll().workspace;
  if (!lastOpenedRoot) return null;
  try {
    if (fsSync.statSync(lastOpenedRoot).isDirectory()) return lastOpenedRoot;
  } catch {
    // Moved/deleted since last launch.
  }
  return null;
}

async function readDirEntries(dirPath) {
  let dirents;
  try {
    dirents = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    return { error: describeDirError(err, dirPath) };
  }
  const entries = dirents
    .filter((d) => !IGNORED_DIR_NAMES.has(d.name))
    .map((d) => ({
      name: d.name,
      path: path.join(dirPath, d.name),
      isDirectory: d.isDirectory(),
    }))
    .sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  return { entries };
}

function describeDirError(err, dirPath) {
  if (err.code === 'ENOENT') {
    return { code: 'DIR_NOT_FOUND', message: `Folder not found: ${dirPath}`, hint: 'It may have been moved or deleted.' };
  }
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return { code: 'PERMISSION_DENIED', message: `Permission denied: ${dirPath}`, hint: 'Check folder permissions and try again.' };
  }
  return { code: 'UNKNOWN_DIR_ERROR', message: `Could not read ${dirPath}: ${err.message}`, hint: 'Check the path and try again.' };
}

// File-tree create/rename/delete (spec gap: the tree could only browse and
// open files, never create/rename/delete one — every other IDE-shell
// feature in this file has a UI entry point except this, confirmed absent
// via a project-wide grep, 2026-09-11). Same error-shape convention as
// readDirEntries above so the renderer's existing error-display path
// (renderer/src/toast.js's showFileError-style handling) needs no new
// branch to show these failures clearly.
function describeWriteError(err, targetPath, verb) {
  if (err.code === 'EEXIST') {
    return { code: 'ALREADY_EXISTS', message: `${targetPath} already exists.`, hint: 'Choose a different name.' };
  }
  if (err.code === 'ENOENT') {
    return { code: 'NOT_FOUND', message: `${targetPath} not found.`, hint: 'It may have already been deleted or moved.' };
  }
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return { code: 'PERMISSION_DENIED', message: `Permission denied: ${targetPath}`, hint: 'Check folder permissions and try again.' };
  }
  if (err.code === 'ENOTEMPTY') {
    return { code: 'NOT_EMPTY', message: `${targetPath} is not empty.`, hint: 'Delete its contents first.' };
  }
  return { code: 'UNKNOWN_WRITE_ERROR', message: `Could not ${verb} ${targetPath}: ${err.message}`, hint: 'Check the path and try again.' };
}

// wx flag (write, fail if exists) makes "create" genuinely create --
// silently overwriting an existing file on a name collision would be a
// real data-loss bug, not a convenience.
async function createFile(dirPath, name) {
  const targetPath = path.join(dirPath, name);
  try {
    await fs.writeFile(targetPath, '', { flag: 'wx' });
    return { path: targetPath };
  } catch (err) {
    return { error: describeWriteError(err, targetPath, 'create') };
  }
}

async function createFolder(dirPath, name) {
  const targetPath = path.join(dirPath, name);
  try {
    await fs.mkdir(targetPath); // no {recursive:true} -- same reasoning as createFile's wx flag: a collision should error, not silently no-op
    return { path: targetPath };
  } catch (err) {
    return { error: describeWriteError(err, targetPath, 'create') };
  }
}

// New Project (spec gap: no menu path to CREATE a new workspace folder, only
// open an existing one). Reuses createFolder's own collision-must-error
// reasoning (no {recursive:true}), then reuses setWorkspaceRoot verbatim so
// the new folder immediately becomes the open workspace exactly like picking
// an existing one would, including persistence via rememberLastOpenedRoot.
async function createProject(parentDir, name) {
  const targetPath = path.join(parentDir, name);
  try {
    await fs.mkdir(targetPath);
  } catch (err) {
    return { error: describeWriteError(err, targetPath, 'create') };
  }
  return setWorkspaceRoot(targetPath);
}

// Close Folder (spec gap: no menu path to close a workspace without opening
// a different one or quitting the app entirely). Deliberately session-only:
// preferencesStore's workspace.lastOpenedRoot is NOT cleared here, so a
// relaunch still restores the last real workspace via getLastOpenedRoot() --
// "close" means "nothing open right now", not "forget this ever existed".
function closeWorkspaceRoot() {
  currentWorkspaceRoot = null;
  return { ok: true };
}

// fs.rename covers both "rename in place" and "move" (same call, Node
// doesn't distinguish) -- the file tree only ever uses the rename-in-place
// case today, but there is no reason to make this function narrower than
// the primitive it wraps.
//
// The OS rename() syscall this wraps silently OVERWRITES an existing file
// at the destination on both Windows and POSIX -- confirmed live (renaming
// a.txt to an already-existing b.txt succeeds with no error, and b.txt's
// content becomes a.txt's). createFile/createFolder above both guard
// against this with an existence check (wx flag / no recursive); rename
// had no equivalent guard, so a user renaming a file to a name that
// happened to collide with an existing one would silently destroy that
// other file with zero warning -- real, silent data loss. Found via a
// rename-collision negative-path test (2026-09-11).
async function renameEntry(oldPath, newPath) {
  if (oldPath === newPath) return { path: newPath };
  let existing = null;
  try {
    existing = await fs.stat(newPath, { bigint: true });
  } catch {
    // ENOENT (nothing at newPath) is the expected, safe-to-proceed case;
    // fall through to the real rename.
  }
  // Something answers at newPath. On a case-insensitive file system (the
  // Windows and macOS defaults) a case-only rename -- readme.md to
  // README.md -- finds the source file itself there, which is not a
  // collision. Compared by file identity rather than by lowercasing the
  // names, so on a case-sensitive file system two genuinely different
  // files (readme.md and README.md) are still reported as a collision.
  if (existing && !(await isSameFile(oldPath, existing))) {
    return { error: { code: 'ALREADY_EXISTS', message: `${newPath} already exists.`, hint: 'Choose a different name.' } };
  }
  try {
    await fs.rename(oldPath, newPath);
    return { path: newPath };
  } catch (err) {
    return { error: describeWriteError(err, oldPath, 'rename') };
  }
}

async function isSameFile(filePath, otherStat) {
  try {
    const stat = await fs.stat(filePath, { bigint: true });
    return stat.dev === otherStat.dev && stat.ino === otherStat.ino;
  } catch {
    return false;
  }
}

async function deleteEntry(targetPath, isDirectory) {
  try {
    if (isDirectory) {
      await fs.rm(targetPath, { recursive: true });
    } else {
      await fs.unlink(targetPath);
    }
    return { ok: true };
  } catch (err) {
    return { error: describeWriteError(err, targetPath, 'delete') };
  }
}

// Serialized: git takes an exclusive .git/index.lock for any index-touching
// command, and a second git process that arrives while that lock is held
// fails outright rather than waiting. The app fans out several git calls per
// folder-open/refresh (fileTree's status overlay, the git panel's status, and
// a concurrent Promise.all branch pair), which raced each other and made
// commits fail intermittently with "Unable to create index.lock: File exists".
// Queueing here fixes every caller at once instead of hunting call sites.
//
// Scope: this only serializes git launched by THIS process. A user running
// git in their own terminal can still collide with us -- unavoidable, and not
// what was failing; the reported contention was entirely self-inflicted.
let gitQueue = Promise.resolve();

// A packaged, GUI-launched Electron app often inherits a more restricted
// PATH than a terminal shell, so a bare 'git' lookup that works fine when
// developing from a terminal can ENOENT once packaged even though Git for
// Windows is genuinely installed. Falls back to the default install
// locations before giving up, and caches whichever binary resolves (bare
// 'git' included) so later calls skip the probe.
let cachedGitBinary = null;

function resolveGitBinaryCandidates() {
  const candidates = [];
  if (process.env.ProgramFiles) {
    candidates.push(path.join(process.env.ProgramFiles, 'Git', 'bin', 'git.exe'));
  }
  if (process.env['ProgramFiles(x86)']) {
    candidates.push(path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'git.exe'));
  }
  return candidates;
}

function resolveGitBinary() {
  if (cachedGitBinary) return cachedGitBinary;
  for (const candidate of resolveGitBinaryCandidates()) {
    if (fsSync.existsSync(candidate)) {
      cachedGitBinary = candidate;
      return cachedGitBinary;
    }
  }
  cachedGitBinary = 'git';
  return cachedGitBinary;
}

// Every git call shares one queue (above), so a git process that never exits
// would block every later one -- status overlay, Changes panel, branch
// picker, commit -- until the app restarts. The usual cause is a credential
// prompt: `git push` to an HTTPS remote with nothing cached waits for a
// username on a terminal this process doesn't have. GIT_TERMINAL_PROMPT=0
// makes git fail that immediately instead of waiting (a GUI credential
// helper such as Git Credential Manager still works), and the timeout is the
// backstop for anything else that hangs (an SSH passphrase prompt, a stuck
// network). Local commands get a short limit; network ones (push) a longer
// one, passed by the caller.
const GIT_TIMEOUT_MS = 60 * 1000;
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

// The timeout is handled here rather than by execFile's own `timeout`, which
// kills only git.exe on Windows: the helper doing the actual waiting (git-
// remote-https, Git Credential Manager's sign-in window, ssh) is git's child
// and kept running. `taskkill /T` ends the whole tree. Elsewhere git runs as
// the leader of its own process group (detached), so one signal to the group
// reaches ssh and other helpers too. Destroying the pipes as well makes sure
// the callback fires even if some process in the tree survives and keeps
// them open.
const IS_WINDOWS = process.platform === 'win32';

// Prefix a path with \\?\ so Windows passes it through CreateProcess without
// applying the 260-char MAX_PATH limit. Required for cwd: a git repo nested
// deep in a monorepo or under a long username can silently hit the limit and
// produce ENOENT at spawn time, indistinguishable from "git not installed".
// UNC paths (\\server\share\...) get the \\?\UNC\ variant instead.
function winLongPath(p) {
  if (!IS_WINDOWS) return p;
  const abs = path.resolve(p);
  if (abs.startsWith('\\\\?\\')) return abs;
  if (abs.startsWith('\\\\')) return '\\\\?\\UNC\\' + abs.slice(2);
  return '\\\\?\\' + abs;
}

function execGit(gitBin, args, cwd, timeout) {
  return new Promise((resolve) => {
    let timedOut = false;
    // detached is POSIX-only here: on Windows it would give git its own
    // console window, and taskkill /T already covers the tree.
    const child = execFile(gitBin, args, { cwd: winLongPath(cwd), env: GIT_ENV, maxBuffer: 10 * 1024 * 1024, detached: !IS_WINDOWS }, (err, stdout, stderr) => {
      clearTimeout(timer);
      if (err) {
        // A timeout only explains a failure. If git exited cleanly in the
        // moment the timer fired, its result stands.
        if (timedOut) err.timedOut = true;
        resolve({ error: err, stderr, stdout });
        return;
      }
      resolve({ stdout });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      const destroyPipes = () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      if (!child.pid) {
        destroyPipes();
      } else if (IS_WINDOWS) {
        execFile('taskkill', ['/F', '/T', '/PID', String(child.pid)], () => {
          destroyPipes();
          child.kill(); // no-op if taskkill already ended it
        });
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL'); // the whole process group
        } catch {
          child.kill('SIGKILL'); // group already gone: at least git itself
        }
        destroyPipes();
      }
    }, timeout);
  });
}

function runGit(args, cwd, { timeout = GIT_TIMEOUT_MS } = {}) {
  const run = async () => {
    const gitBin = cachedGitBinary || 'git';
    const result = await execGit(gitBin, args, cwd, timeout);
    if (result.error && result.error.code === 'ENOENT' && gitBin === 'git' && !cachedGitBinary) {
      // First-ever ENOENT: probe fallback locations and retry once with
      // whatever resolveGitBinary() finds (which may just be 'git' again
      // if Git genuinely isn't installed anywhere expected).
      const resolved = resolveGitBinary();
      if (resolved !== 'git') return execGit(resolved, args, cwd, timeout);
    }
    // stdout is kept on the error path too: git writes several
    // user-facing failure messages to stdout, not stderr -- notably
    // "nothing to commit" on a failed `git commit`. Dropping it here
    // made gitPanel.js's NOTHING_TO_COMMIT mapper unmatchable, so that
    // case always fell through to a raw, unactionable GIT_ERROR.
    return result;
  };
  // then(run, run): the queue must advance even if the previous git call
  // rejected, or one failure would wedge every later call forever.
  const result = gitQueue.then(run, run);
  gitQueue = result.catch(() => {});
  return result;
}

// `git status --porcelain=v1 -z` entries: "XY <path>" (XY = 2-char status
// code, e.g. " M" modified-unstaged, "M " staged, "??" untracked, "A "
// added), NUL-terminated. -z because the plain format wraps any path with a
// space or non-ASCII character in quotes ("my notes.md") and joins renames
// with " -> ", which a file name can also contain. A rename or copy entry
// is followed by one more NUL-terminated field: the old path, skipped here.
//
// Porcelain paths are relative to the REPOSITORY root, not to the folder
// that is open. When the workspace is a subfolder of a repo (repo/packages/
// web), `prefix` (from rev-parse --show-prefix, e.g. "packages/web/") is
// stripped so every relPath is workspace-relative -- which is what the
// callers join to the root and pass back to git with cwd = the workspace.
function parsePorcelainZ(stdout, prefix) {
  const fields = stdout.split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const repoPath = field.slice(3);
    if (/[RC]/.test(code)) i += 1;
    if (!repoPath.startsWith(prefix)) continue;
    entries.push({ code, relPath: repoPath.slice(prefix.length) });
  }
  return entries;
}

// Status of the open folder only (pathspec "."), with workspace-relative
// paths. Returns { entries } or { result } holding the failed runGit result.
async function getGitStatusEntries(workspaceRoot) {
  const prefixResult = await runGit(['rev-parse', '--show-prefix'], workspaceRoot);
  if (prefixResult.error) return { result: prefixResult };
  const prefix = prefixResult.stdout.trim();
  const result = await runGit(['status', '--porcelain=v1', '-z', '--', '.'], workspaceRoot);
  if (result.error) return { result };
  return { entries: parsePorcelainZ(result.stdout, prefix) };
}

function classifyStatus(code) {
  if (!code) return null;
  if (code === '??') return 'untracked';
  if (code[0] !== ' ' && code[0] !== '?') return 'staged';
  if (code[1] !== ' ') return 'modified';
  return null;
}

async function getGitStatus(workspaceRoot) {
  if (!workspaceRoot) return { available: false, statuses: {} };
  const { entries } = await getGitStatusEntries(workspaceRoot);
  if (!entries) {
    // Not a git repo, or git not on PATH — both are normal, non-fatal states
    // for a file tree (spec: overlay markers are additive, tree still works
    // without git).
    return { available: false, statuses: {} };
  }
  const statuses = {};
  for (const { relPath, code } of entries) {
    const abs = path.join(workspaceRoot, relPath);
    const cls = classifyStatus(code);
    if (cls) statuses[abs] = cls;
  }
  return { available: true, statuses };
}

// View-mode (editor-first/chat-first/zen) persistence -- per-workspace, not
// global, so it lives in the workspace's OWN .catalase/ dir rather than
// preferencesStore.js's single global JSON file. .catalase/ is normally a
// packages/ai-backend (Python) concept -- no Electron IPC touches it
// anywhere else in this file -- but routing a trivial layout preference
// through the FastAPI backend would tie it to that process's ~37s cold
// start for no reason, so this reads/writes the file directly instead.
const VALID_VIEW_MODES = new Set(['editor-first', 'chat-first', 'zen']);

function viewModeFilePath(root) {
  return path.join(root, '.catalase', 'view-mode.json');
}

function getViewMode(root) {
  if (!root) return null;
  try {
    const raw = fsSync.readFileSync(viewModeFilePath(root), 'utf-8');
    const parsed = JSON.parse(raw);
    return VALID_VIEW_MODES.has(parsed && parsed.mode) ? parsed.mode : null;
  } catch {
    // Missing file, missing .catalase/ dir (not guaranteed to exist --
    // only the VCM snapshot path creates it, and that may never have run
    // for this workspace), or corrupt JSON -- all just "no saved mode yet".
    return null;
  }
}

function setViewMode(root, mode) {
  if (!root || !VALID_VIEW_MODES.has(mode)) return { ok: false };
  try {
    fsSync.mkdirSync(path.join(root, '.catalase'), { recursive: true });
    fsSync.writeFileSync(viewModeFilePath(root), JSON.stringify({ mode }, null, 2), 'utf-8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

module.exports = { getWorkspaceRoot, setWorkspaceRoot, pickWorkspaceFolder, getLastOpenedRoot, readDirEntries, getGitStatus, getGitStatusEntries, parsePorcelainZ, runGit, createFile, createFolder, renameEntry, deleteEntry, createProject, closeWorkspaceRoot, getViewMode, setViewMode };
