// Catalase — interactive-prompt detection for the terminal PTY (spec
// Section 2: addresses Cursor's "terminal hang" failure mode — an AI agent
// running a shell command on the user's behalf needs to know when the
// process is actually blocked waiting for human input, e.g. `npm install`
// hitting a package.json auto-fix "Would you like to update? (y/N)"
// prompt, rather than silently hanging or being killed as "stuck").
//
// Detection strategy: pattern-match the tail of recent PTY output against
// known interactive-prompt shapes (yes/no confirmations, inquirer-style
// "? question" prompts, sudo password prompts, generic "Press any key"),
// AND require a quiet period after the match (no new output for
// QUIET_MS) before declaring a prompt detected — a prompt string appearing
// mid-stream in a command's own doc output isn't the same as a process
// that has actually stopped and is waiting on stdin.
'use strict';

const QUIET_MS = 400;
const TAIL_CHARS = 500; // only pattern-match the most recent output, not the whole scrollback

// Strips ANSI/VT escape sequences (SGR color codes, cursor positioning
// like \x1b[12;25H, cursor show/hide, screen clear) before pattern
// matching. Real PTY output — PowerShell especially — is riddled with
// these mid-line, which fragments visible text unpredictably at chunk
// boundaries and defeats any regex that assumes a prompt line's visible
// text is contiguous. This is the standard approach real terminal
// emulators use before doing any text-level analysis of their own
// buffer; pattern-matching raw escape-laden PTY bytes directly turned out
// to be fundamentally fragile (found by chasing several individually-
// plausible-looking edge cases live against real PowerShell output before
// landing on this as the actual fix, not another special case).
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*[a-zA-Z]|\x1b[()][0-9A-Za-z]|\x1b[=>]/g;

function stripAnsi(text) {
  return text.replace(ANSI_ESCAPE_RE, '');
}

// Ordered from most to least specific, since detectPromptPattern returns
// the first match — a plain "(y/n)" is common enough that more specific
// forms (inquirer's "?", npm's own prompts) should be checked around it
// but none of these are mutually exclusive to test in a fixed order here.
// Matched against each line of the tail individually (not just the very
// end of the whole chunk) — a shell that immediately re-prints its own
// prompt after a sub-process's output (PowerShell does this, even while a
// prior line is still the thing actually worth surfacing) would otherwise
// break a whole-text end-anchor match on every single quiet-period check,
// even though the process producing the prompt line is genuinely still
// sitting there waiting. Real bug found via a live smoke test against
// actual PowerShell PTY output, not a hypothetical.
const PROMPT_PATTERNS = [
  { name: 'yes_no_confirmation', regex: /\(y\/n\)\s*$/i },
  { name: 'yes_no_confirmation', regex: /\[y\/n\]\s*$/i },
  { name: 'inquirer_prompt', regex: /^\?\s.+$/m },
  { name: 'password_prompt', regex: /password.*:\s*$/i },
  { name: 'press_any_key', regex: /press (any|enter) key.*$/i },
  { name: 'overwrite_confirmation', regex: /overwrite.*\?\s*$/i },
  { name: 'continue_confirmation', regex: /continue\?\s*\(?[yn]/i },
  // PowerShell's native ShouldProcess confirmation prompt (e.g. from
  // Remove-Item -Confirm, or any cmdlet supporting -Confirm): a distinct,
  // very common real-world shape that none of the patterns above catch --
  // "[Y] Yes  [A] Yes to All  [N] No  [L] No to All  [S] Suspend
  // [?] Help (default is "Y"):". Found live: this exact prompt from a
  // real interactive `Remove-Item -Confirm` went undetected end-to-end
  // (banner never appeared) before this pattern was added. Matched against
  // "(default is ...)"  alone (not requiring "[Y] Yes" on the SAME line)
  // because PowerShell's own cursor-positioning escapes routinely split
  // this one visual prompt across two "lines" once stripped -- confirmed
  // live: "[S] Suspend[?] Help (default is \"Y\"):" lands as its own line,
  // separate from the "[Y] Yes ... [L] No to All" line before it, and
  // detectPromptPattern only tests one candidate line at a time.
  { name: 'powershell_should_process', regex: /\(default is\s*"[yn]"\)\s*:?\s*$/i },
];

// A shell reprints its own prompt (PowerShell's "PS C:\path>", bash's
// "user@host:~/path$", a bare "$"/">"/"#") immediately after a
// sub-process's output completes. stripAnsi() removes color/cursor-hide
// codes, but PowerShell also uses CURSOR-POSITIONING escapes (\x1b[12;25H)
// to literally redraw/overwrite characters in place — stripping just the
// escape bytes doesn't reconstruct the actual on-screen layout, so the
// reprinted prompt can end up split across what looks like multiple
// "lines" after stripping even though nothing was really a line break on
// screen. Rather than trying to perfectly reconstruct cursor-addressed
// layout (a much bigger undertaking than this feature warrants), check
// each of the last few non-empty lines individually for BOTH a shell-
// prompt shape to skip AND a real prompt pattern to report — whichever
// comes first scanning from the bottom up is what actually matters.
const SHELL_PROMPT_LINE_RE = /^(PS [A-Za-z]:\\?[^\r\n]*>?|[\w.-]+@[\w.-]+:[^\r\n]*[$#]?|[$#>])\s*$/;

// Whether a SHELL_PROMPT_LINE_RE-matched line actually contains its
// terminator character (>, $, or #) somewhere, rather than only matching
// because that terminator is optional in the looser pattern above. Used to
// tell a COMPLETE, well-formed prompt (terminator genuinely present --
// e.g. "PS C:\...>", "PS C:\...> npm test" with a command typed after it,
// "user@host:~$") apart from a mid-word-TRUNCATED fragment with no
// terminator anywhere (e.g. "PS C:\Users\jane.doe.lo", cut off by a PTY
// chunk boundary before the shell finished redrawing it -- see the
// truncated-prompt test). Deliberately does NOT require the terminator to
// be the last character on the line: trailing text after it (a command the
// user already typed) doesn't make the prompt itself any less complete or
// any less proof that the shell has returned control.
function isCompleteShellPrompt(line) {
  return /[>$#]/.test(line);
}

// Trims a shell's own reprinted prompt off the END of a line, when it's
// been concatenated directly onto real content with no newline separating
// them (observed live: "Overwrite existing file? (y/n)PS C:\...>  ").
// Distinct from SHELL_PROMPT_LINE_RE, which only matches a line that is
// ENTIRELY a shell prompt and nothing else.
const TRAILING_SHELL_PROMPT_SUFFIX_RE = /(PS [A-Za-z]:\\?[^>\r\n]*>|[\w.-]+@[\w.-]+:[^$#\r\n]*[$#])\s*$/;

function detectPromptPattern(text) {
  const tail = stripAnsi(text.slice(-TAIL_CHARS));
  const lines = tail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Scan the last few non-empty lines (not just the very last one, and not
  // stopping at the first non-match) — cursor-positioning escape codes
  // (\x1b[row;colH) can fragment what's visually one prompt message across
  // what looks like several "lines" once just the escape bytes are
  // stripped, since that doesn't reconstruct the actual on-screen layout.
  // Skip lines that are themselves just the shell's own reprinted prompt
  // (PS C:\..., user@host:~$, etc.) — those aren't the message to report,
  // but their presence doesn't mean nothing else nearby matters either.
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
    const line = lines[i];
    if (SHELL_PROMPT_LINE_RE.test(line)) {
      // A COMPLETE, well-formed shell prompt (terminator character
      // actually present, not just optional) as the very last line is an
      // unambiguous idle signal, regardless of what came before it -- the
      // shell has genuinely returned control, so an older matched-looking
      // line above it (e.g. a stale "Continue? (y/n)") is no longer
      // pending. Stop immediately rather than reporting a false positive
      // (bug B4: "Write-Output 'Continue? (y/n)'; Write-Output 'done'"
      // used to still raise the waiting-for-input banner because the old
      // logic kept scanning past ANY prompt within the last two lines).
      //
      // A prompt match that is NOT complete (e.g. a mid-word-truncated PTY
      // chunk like "PS C:\Users\jane.doe.lo" with no closing ">") is
      // still genuinely ambiguous even as the last line -- it could be a
      // real prompt still being drawn -- so it keeps the old
      // continue-scanning-upward behavior rather than being treated as a
      // confident idle signal.
      //
      // The other remaining ambiguous case is a COMPLETE shell prompt
      // fragmented across exactly the last two physical lines by
      // PowerShell's cursor-positioning escapes (e.g. "PS
      // C:\Users\test.user" on the second-to-last line, "name>" completing
      // it on the last) -- so a complete-prompt match at the SECOND-to-last
      // line still keeps scanning upward past it too, since it isn't
      // reliably a second, separate, older idle prompt. A complete prompt
      // any further back than that (3rd-from-last or earlier) also means
      // idle, same as the true-last-line case.
      if (!isCompleteShellPrompt(line) || i === lines.length - 2) continue;
      break;
    }
    const withoutTrailingPrompt = line.replace(TRAILING_SHELL_PROMPT_SUFFIX_RE, '').trimEnd();
    const candidate = withoutTrailingPrompt || line;
    for (const { name, regex } of PROMPT_PATTERNS) {
      if (regex.test(candidate)) {
        return { name, matchedText: candidate };
      }
    }
  }
  return null;
}

/**
 * Wraps a PTY's onData stream with prompt detection. Calls onPromptDetected
 * once per "quiet period after a pattern match" — not on every matching
 * chunk, since a slow-scrolling install log could otherwise re-trigger
 * repeatedly while genuinely still running (not actually blocked).
 */
function createPromptWatcher({ onPromptDetected }) {
  let recentOutput = '';
  let quietTimer = null;
  let alreadyNotifiedForThisQuietPeriod = false;
  // Set once the PTY has exited. A dead shell cannot be waiting on stdin, so
  // anything still pending after that point is by definition a false positive
  // -- e.g. a command whose final output line happens to end in "(y/n)"
  // landing inside the quiet window just as the shell exits.
  let disposed = false;

  function feed(chunk) {
    if (disposed) return;
    recentOutput = (recentOutput + chunk).slice(-TAIL_CHARS * 2);
    alreadyNotifiedForThisQuietPeriod = false;

    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      if (disposed || alreadyNotifiedForThisQuietPeriod) return;
      const match = detectPromptPattern(recentOutput);
      if (match) {
        alreadyNotifiedForThisQuietPeriod = true;
        onPromptDetected(match);
      }
    }, QUIET_MS);
  }

  function reset() {
    recentOutput = '';
    alreadyNotifiedForThisQuietPeriod = false;
    if (quietTimer) clearTimeout(quietTimer);
  }

  // Permanent: a watcher is disposed when its PTY exits, and must never fire
  // afterwards. Clearing the timer alone left a race -- the callback could
  // already be queued on the event loop by the time dispose() ran.
  function dispose() {
    disposed = true;
    if (quietTimer) clearTimeout(quietTimer);
  }

  return { feed, reset, dispose };
}

module.exports = { detectPromptPattern, createPromptWatcher, QUIET_MS };
