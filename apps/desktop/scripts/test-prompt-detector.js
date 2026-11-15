// Catalase — unit tests for main/promptDetector.js. Plain Node `assert`,
// no test framework dependency — this is the one pure-logic module in the
// desktop app without an Electron dependency, so it doesn't need the
// Electron smoke harness or Playwright to exercise it; everything else in
// apps/desktop is tested that way because it genuinely needs a real window.
const assert = require('node:assert');
const { detectPromptPattern, createPromptWatcher, QUIET_MS } = require('../main/promptDetector.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`[test-prompt-detector] PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`[test-prompt-detector] FAIL: ${name}`);
    console.error(`  ${err.message}`);
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`[test-prompt-detector] PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`[test-prompt-detector] FAIL: ${name}`);
    console.error(`  ${err.message}`);
  }
}

test('detects a plain (y/n) confirmation', () => {
  const match = detectPromptPattern('Do you want to continue? (y/n)');
  assert.ok(match, 'expected a match');
  assert.strictEqual(match.name, 'yes_no_confirmation');
});

test('detects a bracketed [Y/n] confirmation', () => {
  const match = detectPromptPattern('Overwrite existing file? [Y/n]');
  assert.ok(match);
});

test('detects an inquirer-style "? question" prompt (npm/yarn CLIs)', () => {
  const match = detectPromptPattern('Some install log line\n? Would you like to update package.json?');
  assert.ok(match, 'expected inquirer_prompt to match');
  assert.strictEqual(match.name, 'inquirer_prompt');
});

test('detects a sudo-style password prompt', () => {
  const match = detectPromptPattern('[sudo] password for user:');
  assert.ok(match);
  assert.strictEqual(match.name, 'password_prompt');
});

test('detects "Press any key to continue"', () => {
  const match = detectPromptPattern('Installation complete. Press any key to continue...');
  assert.ok(match);
});

test('does NOT match ordinary command output with no prompt shape', () => {
  const match = detectPromptPattern('Compiling 42 files...\nBuild succeeded in 3.2s\n');
  assert.strictEqual(match, null, 'expected no match on ordinary output');
});

test('does NOT match a "y/n" appearing mid-sentence in doc output, not at end of line', () => {
  // e.g. a --help listing that mentions the y/n flag format without
  // actually being an interactive prompt right now.
  const match = detectPromptPattern('Pass --confirm=(y/n) as an argument to skip this prompt in scripts.\nDone.');
  assert.strictEqual(match, null);
});

test('detects a prompt even when the shell immediately concatenates its own next prompt onto the same line with no newline (real PowerShell PTY behavior)', () => {
  // Exactly the shape observed live in a real smoke-test run: PowerShell
  // re-prints "PS C:\...>" directly after a sub-process's last output line,
  // with no separating newline — an end-anchored match against the raw
  // tail would otherwise never fire again once this happens.
  const match = detectPromptPattern('Overwrite existing file? (y/n)PS C:\\Users\\test> ');
  assert.ok(match, 'expected a match even with a concatenated shell prompt suffix');
  assert.strictEqual(match.name, 'yes_no_confirmation');
});

test('detects a prompt with a concatenated bash-style prompt suffix too', () => {
  const match = detectPromptPattern('Continue? (y/n)user@host:~/project$ ');
  assert.ok(match);
});

test('detects a prompt even when the shell\'s next-prompt line arrives TRUNCATED mid-word at a chunk boundary (real PTY behavior)', () => {
  // Exactly the shape captured live in a real smoke-test run: PTY data
  // isn't guaranteed to arrive in line-sized pieces, so the shell's own
  // next-prompt line can be cut off mid-hostname with no closing ">" yet.
  const match = detectPromptPattern('Overwrite existing file? (y/n)\r\nPS C:\\Users\\jane.doe.lo');
  assert.ok(match, 'expected a match even with a truncated trailing shell-prompt line');
  assert.strictEqual(match.name, 'yes_no_confirmation');
});

test('detects a prompt in real, fully fragmented PowerShell PTY output (cursor-positioning escapes split the message across multiple apparent lines)', () => {
  // The exact chunk sequence captured live from a real PowerShell PTY
  // session running `Write-Host "Overwrite existing file? (y/n)"` — this
  // is the actual bug repro, not a synthetic simplification. PowerShell's
  // syntax-highlighting + cursor-positioning escapes (\x1b[row;colH) mean
  // "Overwrite existing file? (y/n)" doesn't arrive as one clean line even
  // after ANSI-code stripping; the escape-driven cursor jumps fragment it
  // across what looks like several separate lines, one of which is the
  // shell's own reprinted "PS C:\...>" prompt, itself split mid-word.
  const chunks = [
    '\u001b[93mW',
    '\u001b[?25l\u001b[m\u001b[91m\u001b[13;4H> \u001b[93mWrite-Host \u001b[36m"Overwrit',
    '\u001b[m\r\n\u001b[12;4H> \u001b[93mWrite-Host \u001b[36m"Overwrite existing file? (y/n)"  \u001b[13;24H\u001b[?25h',
    '\u001b[m\r\n',
    'Overwrite existing file? ',
    '\r\n\u001b[12;25H (y/n)',
    '\r\nPS C:\\Users\\test.user',
    '\r\n\u001b[12;25Hname>\u001b[1C',
  ];
  let recent = '';
  for (const c of chunks) recent = (recent + c).slice(-1000);

  const match = detectPromptPattern(recent);
  assert.ok(match, `expected a match against real fragmented PowerShell output, got: ${JSON.stringify(recent)}`);
  assert.strictEqual(match.name, 'yes_no_confirmation');
});

test('only looks at the tail of very long output (does not false-positive on old scrollback)', () => {
  const longOutput = 'y/n appeared way back here\n'.repeat(200) + 'Compiling...\nDone building successfully.';
  const match = detectPromptPattern(longOutput);
  assert.strictEqual(match, null, 'a stale "y/n" far back in scrollback should not trigger a match against current output');
});

// B4 fix (v1.0.1): a stale "Continue? (y/n)" line followed by a genuinely
// fresh, idle shell prompt used to still match, because the scan loop
// `continue`d past any shell-prompt line instead of stopping at it.
test('B4: does NOT false-positive on a stale (y/n) line once a fresh idle prompt and real output have appeared after it', () => {
  // The shell-prompt line here is 3+ lines back from the tail, so it's
  // unambiguously a separate, already-resolved prompt -- not a fragment of
  // whatever's on the last line (that ambiguity is only possible within
  // the last 2 lines, per the fragmented-PowerShell-output test above).
  const match = detectPromptPattern('Continue? (y/n)\nPS C:\\Users\\test> npm test\nRunning tests...\nAll tests passed.');
  assert.strictEqual(match, null, 'a fresh idle prompt followed by real output means the command already finished');
});

test('B4 regression guard: a genuinely fresh prompt as the very last line still matches (PowerShell may reprint mid-wait)', () => {
  const match = detectPromptPattern('Overwrite existing file? (y/n)');
  assert.ok(match, 'expected a match when the prompt shape is truly the last line');
  assert.strictEqual(match.name, 'yes_no_confirmation');
});

// B4 fix (v1.0.3): the exact repro from the Bug Report -- a stale
// "Continue? (y/n)" line immediately followed by the shell's fresh, COMPLETE
// idle prompt as the very last line (only 1 line back, not 3+). The old
// logic's `i >= lines.length - 2 -> continue` treated ANY prompt within the
// last two lines as ambiguous and scanned past it, so this used to still
// report a match even though the shell had genuinely returned to idle.
test('B4 (v1.0.3 repro): does NOT false-positive when a stale (y/n) line is immediately followed by a complete fresh idle prompt as the last line', () => {
  const match = detectPromptPattern('Continue? (y/n)\nPS C:\\Users\\test>');
  assert.strictEqual(match, null, 'a complete shell prompt as the very last line means the shell already returned to idle');
});

test('B4 (v1.0.3) -ve: a genuinely blocked prompt as the true last line still fires (fix must not make everything idle)', () => {
  const match = detectPromptPattern('Some setup output...\nPassword:');
  assert.ok(match, 'a real blocked password prompt as the last line must still be detected');
  assert.strictEqual(match.name, 'password_prompt');
});

test('B4 (v1.0.3) regression: the split-prompt-across-last-2-lines ambiguity is still preserved (2nd-to-last line prompt keeps scanning upward)', () => {
  // Mirrors the fragmented-PowerShell-output case above: a shell-prompt-
  // shaped fragment on the SECOND-to-last line must still be treated as
  // possibly-incomplete (part of the shell's own reprinted prompt being
  // split across 2 lines), not as proof the shell is idle -- so the real
  // pending question one line further back must still be reported.
  const match = detectPromptPattern('Continue? (y/n)\nPS C:\\Users\\test.user\nname>');
  assert.ok(match, 'expected the ambiguous 2nd-to-last-line prompt fragment to still allow scanning past it to the real pending prompt');
  assert.strictEqual(match.name, 'yes_no_confirmation');
});

runAsyncTests();

async function runAsyncTests() {
  await asyncTest('watcher fires onPromptDetected only after a quiet period, not immediately on a matching chunk', async () => {
    let notified = false;
    const watcher = createPromptWatcher({ onPromptDetected: () => { notified = true; } });
    watcher.feed('Continue? (y/n) ');
    assert.strictEqual(notified, false, 'should not fire before the quiet period elapses');
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS + 100));
    assert.strictEqual(notified, true, 'should fire after the quiet period with no further output');
    watcher.dispose();
  });

  await asyncTest('watcher does NOT fire while output keeps streaming (still genuinely running, not blocked)', async () => {
    let notified = false;
    const watcher = createPromptWatcher({ onPromptDetected: () => { notified = true; } });
    // Simulate a slow install log that happens to contain "y/n" in a doc
    // line, but keeps producing new output — never actually goes quiet.
    for (let i = 0; i < 5; i++) {
      watcher.feed(`installing dependency ${i} (y/n flags supported)...\n`);
      await new Promise((resolve) => setTimeout(resolve, QUIET_MS / 2));
    }
    assert.strictEqual(notified, false, 'should not fire while output is still actively streaming');
    watcher.dispose();
  });

  await asyncTest('watcher fires only once per quiet period, not repeatedly', async () => {
    let notifyCount = 0;
    const watcher = createPromptWatcher({ onPromptDetected: () => { notifyCount++; } });
    watcher.feed('Overwrite? (y/n) ');
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS + 300));
    assert.strictEqual(notifyCount, 1);
    watcher.dispose();
  });

  await asyncTest('watcher.reset() clears state so a resolved prompt does not immediately re-fire on the command echoing the typed response', async () => {
    let notifyCount = 0;
    const watcher = createPromptWatcher({ onPromptDetected: () => { notifyCount++; } });
    watcher.feed('Continue? (y/n) ');
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS + 100));
    assert.strictEqual(notifyCount, 1, 'first prompt should have fired');

    watcher.reset(); // simulates terminal:write resetting on user input, per terminal.js
    watcher.feed('y\n'); // the shell echoing back what was typed
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS + 100));
    assert.strictEqual(notifyCount, 1, 'echoing the typed response should not re-trigger a prompt notification');
    watcher.dispose();
  });

  console.log(`\n[test-prompt-detector] ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}
