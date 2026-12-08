import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The app's real preferences file. Electron's userData directory is named after the
 * package `name` (catalase-desktop), not the product name, so it is NOT %APPDATA%/Catalase.
 *
 * The suite drives the installed app with the machine's real userData, so this is the same
 * file the person running the suite uses day to day.
 */
export const PREFERENCES_PATH = path.join(
  process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'),
  'catalase-desktop',
  'catalase-preferences.json'
);

const BACKUP_PATH = path.join(os.tmpdir(), 'catalase-e2e-preferences-backup.json');
const NO_FILE_MARKER = '__catalase_e2e_no_preferences_file__';

function readPreferences(): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(PREFERENCES_PATH, 'utf-8'));
  } catch {
    return {};
  }
}

/**
 * Sets (or clears, with null) the folder 1.0.0 reopens automatically on launch.
 *
 * WHY EVERY LAUNCH CLEARS THIS: 1.0.0 persists the last-opened folder
 * (workspace.lastOpenedRoot) and reopens it on the next launch. With a shared userData
 * directory that silently couples every test to whichever test ran before it, and it does
 * two concrete kinds of damage:
 *
 *   - Guards go falsely green. "Open Folder populates the SCM panel" passes even with Open
 *     Folder broken, because the folder was already restored at startup.
 *   - The suite opens the tester's REAL project. On the assessment machine this held a
 *     personal repository; VCM and git tests act on "the current workspace", so they could
 *     have written .catalase/ snapshots into it.
 *
 * Clearing it before each launch restores the pre-1.0 contract these tests were written
 * against: a launch starts with no folder unless the test passes one.
 */
export function setLastOpenedRoot(root: string | null): void {
  const prefs = readPreferences();
  prefs.workspace = { ...(prefs.workspace ?? {}), lastOpenedRoot: root };
  fs.mkdirSync(path.dirname(PREFERENCES_PATH), { recursive: true });
  fs.writeFileSync(PREFERENCES_PATH, JSON.stringify(prefs, null, 2), 'utf-8');
}

export function getLastOpenedRoot(): string | null {
  return readPreferences().workspace?.lastOpenedRoot ?? null;
}

/**
 * A long-lived note of the last real folder seen in the tester's preferences.
 *
 * WHY THIS EXISTS: the backup below is taken at global-setup, but every launch in the suite
 * clears lastOpenedRoot. If a run is interrupted (a killed process, a crash, Ctrl-C) teardown
 * never runs, so the live file is left cleared -- and the NEXT run's setup then backs up that
 * cleared state as if it were the tester's own, at which point the real value is gone for
 * good. That happened during the 1.0.5 round and lost a real setting.
 *
 * This sidecar outlives individual runs and holds nothing but a folder path, so a restore can
 * repair a null that a previous interrupted run introduced.
 */
const LAST_FOLDER_PATH = path.join(os.tmpdir(), 'catalase-e2e-last-folder.json');

/**
 * Could this path plausibly be the tester's own project?
 *
 * Added after the sidecar was poisoned on 1.0.12. `workspace-new-project.spec.ts` opens a
 * folder under the OS temp directory; a run that ended without teardown left that temp path
 * in the live preferences, the next setup recorded it here as "the tester's real folder",
 * and the repair below then had nothing true left to restore. The tester's actual project
 * was only recoverable because it was still in this conversation.
 *
 * Two cheap rules keep a test's own scratch folder out of this file: never a path under the
 * OS temp directory, and never a path that no longer exists.
 */
function isTesterFolder(root: string | null | undefined): root is string {
  if (!root) return false;
  const temp = path.resolve(os.tmpdir()).toLowerCase();
  const candidate = path.resolve(root).toLowerCase();
  if (candidate === temp || candidate.startsWith(temp + path.sep)) return false;
  return fs.existsSync(root);
}

function rememberRealFolder(): void {
  const root = getLastOpenedRoot();
  if (!isTesterFolder(root)) return;
  try {
    fs.writeFileSync(LAST_FOLDER_PATH, JSON.stringify({ lastOpenedRoot: root }), 'utf-8');
  } catch {
    // Best effort: losing the note only costs the repair below.
  }
}

function rememberedRealFolder(): string | null {
  try {
    return JSON.parse(fs.readFileSync(LAST_FOLDER_PATH, 'utf-8')).lastOpenedRoot ?? null;
  } catch {
    return null;
  }
}

/**
 * Called from global-setup. Never overwrites an existing backup: one left behind means a
 * previous run was interrupted before teardown, so THAT copy is the genuine pre-suite
 * state and the live file may already hold test values.
 */
export function backupPreferences(): void {
  rememberRealFolder();
  if (fs.existsSync(BACKUP_PATH)) return;
  const content = fs.existsSync(PREFERENCES_PATH)
    ? fs.readFileSync(PREFERENCES_PATH, 'utf-8')
    : NO_FILE_MARKER;
  fs.writeFileSync(BACKUP_PATH, content, 'utf-8');
}

/** Called from global-teardown: puts the tester's preferences back exactly as they were. */
export function restorePreferences(): void {
  if (!fs.existsSync(BACKUP_PATH)) return;
  const content = fs.readFileSync(BACKUP_PATH, 'utf-8');
  if (content === NO_FILE_MARKER) {
    fs.rmSync(PREFERENCES_PATH, { force: true });
  } else {
    fs.writeFileSync(PREFERENCES_PATH, content, 'utf-8');
  }
  fs.rmSync(BACKUP_PATH, { force: true });

  // Repair a folder lost to an earlier interrupted run. Originally this only filled in a
  // null, which was too narrow: on 1.0.12 an interrupted run left a TEMP path from
  // `workspace-new-project.spec.ts` rather than a null, the repair saw a non-null value and
  // did nothing, and the tester's own folder stayed lost. Anything that cannot be the
  // tester's folder -- null, a path under the OS temp directory, a path that no longer
  // exists -- is now repairable; a real folder is still never overwritten.
  if (!isTesterFolder(getLastOpenedRoot())) {
    const remembered = rememberedRealFolder();
    if (isTesterFolder(remembered)) setLastOpenedRoot(remembered);
  }
}
