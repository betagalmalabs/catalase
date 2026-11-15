// Catalase — persistent error log.
//
// Exists because a user hitting a bug previously had no way to report it
// except screenshotting toast notifications: errors were shown in the UI
// and written to the devtools console, both of which vanish when the app
// closes and neither of which a non-developer can easily send along. A
// real on-disk log means "what went wrong?" is answerable after the fact.
//
// Deliberately local-only: nothing is uploaded anywhere. This is a file
// the user can read, attach to an issue, or delete — not telemetry.
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

// Bounded so a crash-looping renderer cannot fill the disk. Rotated at
// this size rather than truncated, so the most recent errors — the ones
// that actually explain a live problem — are never the ones discarded.
const MAX_LOG_BYTES = 2 * 1024 * 1024;

function logPath() {
  return path.join(app.getPath('userData'), 'catalase-errors.log');
}

function rotateIfOversized(file) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
      // One generation of history is enough to cover "it broke, I
      // restarted, it broke again" without unbounded growth.
      fs.renameSync(file, `${file}.1`);
    }
  } catch {
    // A rotation failure must never prevent the actual error from being
    // recorded — worst case the file grows past the cap this once.
  }
}

/**
 * Appends one structured error entry.
 * @param {object} entry
 * @param {string} entry.kind    e.g. 'UNCAUGHT_ERROR', 'UNHANDLED_REJECTION', 'MAIN_PROCESS'
 * @param {string} entry.message
 * @param {string} [entry.detail] stack trace or extra context
 * @param {string} [entry.source] 'renderer' | 'main'
 */
function appendError({ kind, message, detail, source = 'renderer' } = {}) {
  if (!message && !detail) return;
  const file = logPath();
  rotateIfOversized(file);

  const record = [
    `[${new Date().toISOString()}] ${source}/${kind || 'ERROR'}`,
    `  ${message || '(no message)'}`,
    detail ? `  ${String(detail).split('\n').join('\n  ')}` : null,
    '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    fs.appendFileSync(file, record + '\n', 'utf-8');
  } catch {
    // Logging must never itself throw into the error path that called it —
    // that turns one bug into an unrecoverable loop.
  }
}

/** Records app/version context once per launch, so a log excerpt is
 *  self-describing without the reporter having to remember their version. */
function logSessionHeader() {
  try {
    appendError({
      source: 'main',
      kind: 'SESSION_START',
      message: `Catalase ${app.getVersion()} — Electron ${process.versions.electron}, ${process.platform} ${process.arch}`,
    });
  } catch {
    // Non-fatal: a missing header only makes the log slightly less useful.
  }
}

module.exports = { appendError, logSessionHeader, logPath };
