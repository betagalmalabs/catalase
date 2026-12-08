import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { TerminalPanel } from '../page-objects/TerminalPanel';

/**
 * Interactive-prompt detection — new in 0.0.4 (main/promptDetector.js + main/terminal.js).
 *
 * The main process watches the PTY's own output for known prompt shapes AND requires a
 * 400ms quiet period before declaring a prompt, so a prompt-looking string scrolling past
 * mid-command does not trigger it — only a process that has actually stopped and is
 * waiting on stdin. The renderer surfaces this as `⚠ Waiting for input: "<text>"` in
 * `.terminal-prompt-banner`, and any input written to the terminal clears it again.
 *
 * This matters because it is the app's answer to the "agent runs a command that silently
 * blocks forever" failure mode, so both halves are worth guarding: it must fire when a
 * command really is blocked, and it must NOT fire on ordinary output.
 */

test('a blocked interactive prompt raises the waiting-for-input banner', async ({}, testInfo) => {
  testInfo.setTimeout(120_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const terminal = new TerminalPanel(window);
    await expect(terminal.screen).toBeVisible({ timeout: 30_000 });
    // Let the shell finish printing its own banner/prompt before typing.
    await expect
      .poll(async () => (await terminal.text()).includes('>'), { timeout: 30_000 })
      .toBe(true);

    await expect(terminal.promptBanner).toBeHidden();

    // Read-Host genuinely blocks on stdin and prints "Password: ", which is one of the
    // shapes promptDetector.js recognises (password_prompt).
    await terminal.run('Read-Host "Password"');

    await expect(terminal.promptBanner).toBeVisible({ timeout: 20_000 });
    await expect(terminal.promptBanner).toContainText(/Waiting for input/i);

    await testInfo.attach('prompt-detected', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });

    // Answering the prompt must clear the banner (terminal:promptResolved).
    await terminal.run('hunter2');
    await expect(terminal.promptBanner).toBeHidden({ timeout: 20_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * REGRESSION GUARD for a confirmed 0.0.4 bug — prompt detection false-positives on
 * completed command output.
 *
 * `Write-Output "Continue? (y/n)"` prints a prompt-SHAPED string and then exits; the
 * shell returns to its own prompt and nothing is waiting on stdin. The banner still
 * appears, claiming the terminal is blocked waiting for input.
 *
 * The quiet-period rule cannot separate these two cases on its own: once a command
 * finishes, output stops, so the 400ms quiet timer fires exactly as it would for a
 * genuinely blocked process. `SHELL_PROMPT_LINE_RE` is meant to cover this by skipping the
 * shell's own reprinted prompt, but the loop only SKIPS those lines and keeps scanning
 * further back — so it walks past the fresh `PS C:\...>` and matches the stale
 * "Continue? (y/n)" line above it.
 *
 * This is the same class of false positive promptDetector.js's own comments describe
 * having chased live against PowerShell output, so it is worth a standing guard: a
 * detector that cries wolf on ordinary output is arguably worse than none, since the
 * feature exists to tell an agent when a command is genuinely stuck.
 *
 * FIXED IN 1.0.5, kept as a regression test. promptDetector.js now treats a COMPLETE shell
 * prompt (one that actually contains its >, $ or # terminator) on the last line as an
 * unambiguous idle signal and stops scanning, instead of walking past any prompt in the last
 * two lines. Running the shipped modules directly against the same input:
 *
 *   output then complete prompt   1.0.0 banner   1.0.2 banner   1.0.5 silent
 *   prompt third-from-last        1.0.0 banner   1.0.2 silent   1.0.5 silent
 *   genuinely blocked Password:   1.0.0 banner   1.0.2 banner   1.0.5 banner
 *
 * A prompt still being drawn (truncated, no terminator) or split across the last two lines
 * is still treated as ambiguous by design, and still raises the banner.
 */
test('ordinary command output does not raise the waiting-for-input banner', async ({}, testInfo) => {
  testInfo.setTimeout(120_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const terminal = new TerminalPanel(window);
    await expect(terminal.screen).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => (await terminal.text()).includes('>'), { timeout: 30_000 })
      .toBe(true);

    // Prints a string that LOOKS like a confirmation prompt but is just output — the
    // command completes and the shell returns to its own prompt. The quiet-period plus
    // shell-prompt-skipping logic is what has to tell these apart, and this is exactly
    // the case promptDetector.js's comments describe having got wrong before.
    await terminal.run('Write-Output "Continue? (y/n)"; Write-Output "done"');

    await expect
      .poll(async () => (await terminal.text()).includes('done'), { timeout: 20_000 })
      .toBe(true);
    // Well past the 400ms quiet period at this point.
    await window.waitForTimeout(3000);

    await testInfo.attach('no-prompt-expected', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });
    await expect(
      terminal.promptBanner,
      'completed command output must not be reported as a blocked prompt'
    ).toBeHidden();
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * PowerShell's own ShouldProcess confirmation — a pattern 0.1.0 added after finding that
 * this extremely common real-world prompt went undetected end to end.
 *
 * The prompt looks like:
 *   [Y] Yes  [A] Yes to All  [N] No  [L] No to All  [S] Suspend  [?] Help (default is "Y"):
 *
 * The app matches on the `(default is "Y"):` tail ALONE rather than requiring `[Y] Yes` on
 * the same line, because PowerShell's cursor-positioning escapes split this single visual
 * prompt across two lines once stripped, and the detector only ever tests one candidate
 * line at a time. That subtlety is the whole reason the pattern is easy to get wrong, so
 * it is worth a test rather than a code read.
 *
 * `Remove-Item -Confirm` on a real file is used because it is the way a user actually
 * meets this prompt — and it genuinely blocks, which is the condition being detected.
 */
test('a PowerShell -Confirm prompt raises the waiting-for-input banner', async ({}, testInfo) => {
  testInfo.setTimeout(150_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const terminal = new TerminalPanel(window);
    await expect(terminal.screen).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => (await terminal.text()).includes('>'), { timeout: 30_000 })
      .toBe(true);

    await expect(terminal.promptBanner).toBeHidden();

    // Create a throwaway file in the shell's own cwd, then ask to remove it with -Confirm.
    await terminal.run('Set-Content -Path .catalase-confirm-probe.txt -Value probe');
    await window.waitForTimeout(2000);
    await terminal.run('Remove-Item .catalase-confirm-probe.txt -Confirm');

    await expect(
      terminal.promptBanner,
      'a blocking PowerShell -Confirm prompt should raise the banner'
    ).toBeVisible({ timeout: 25_000 });

    await testInfo.attach('powershell-confirm-banner', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });

    // Answer it so the shell is not left blocked, and clean the probe file up.
    await terminal.run('Y');
  } finally {
    await closeCatalaseWithin(app);
  }
});
