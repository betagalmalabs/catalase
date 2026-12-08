import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { TerminalPanel } from '../page-objects/TerminalPanel';

/**
 * A second terminal session for the same window — the 1.0.23 fix, first delivered here.
 *
 * The bug: `terminal:create` keys its pty and prompt watcher by `webContents.id`, so a
 * second create for the same window registers under an identical key. node-pty's `kill()`
 * does not fire `onExit` synchronously, so the OLD shell's `onExit` arrives after the NEW
 * shell has already registered — and deleted the new shell's own map entry and disposed its
 * prompt watcher. Every keystroke after that went nowhere, with no error.
 *
 * WHY THIS IS WORTH A TEST RATHER THAN A FOOTNOTE. The failure is silent and permanent: the
 * terminal still renders, still takes focus, still shows a cursor, and simply never responds
 * again for the life of the window. Nothing in the UI says so. A test that only opens one
 * terminal and runs one command — which is what `terminal-launch.spec.ts` does — cannot see
 * it, because the bug needs a SECOND create to appear at all.
 *
 * This drives `window.catalase.terminal.create()` directly, which is the real preload API
 * the renderer itself uses. There is no UI affordance for "new terminal session" in this
 * build, so the second create is reachable only this way — and the fix's own comment cites
 * the same path.
 */

test('a second terminal session leaves the terminal still able to run commands', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();

    const terminal = new TerminalPanel(window);
    await expect(terminal.panel).toBeVisible({ timeout: 30_000 });
    await expect(terminal.terminalFailedToStart).toHaveCount(0);

    // Prove the first session works, so a later failure is attributable to the second
    // create rather than to the terminal never having worked here at all.
    const firstMarker = `first-session-${Date.now()}`;
    await terminal.run(`echo ${firstMarker}`);
    await expect
      .poll(async () => terminal.text(), {
        message: 'the first terminal session should echo back',
        timeout: 30_000,
      })
      .toContain(firstMarker);

    // Now create a second session for the SAME window — the exact shape of the bug.
    const second = await window.evaluate(async () => {
      const api = (
        window as unknown as {
          catalase: { terminal: { create: (size: { cols: number; rows: number }) => Promise<{ pid?: number }> } };
        }
      ).catalase.terminal;
      return api.create({ cols: 80, rows: 24 });
    });
    expect(second?.pid, 'the second terminal:create should return a real pid').toBeTruthy();

    // The old shell's delayed onExit lands somewhere in here. Before the fix, it deleted the
    // NEW shell's bookkeeping during this window, so the wait is deliberate rather than
    // incidental: firing the next command too early could beat the stale callback and pass.
    await window.waitForTimeout(3_000);

    const secondMarker = `second-session-${Date.now()}`;
    await terminal.run(`echo ${secondMarker}`);
    await expect
      .poll(async () => terminal.text(), {
        message:
          'after a second terminal:create, terminal I/O should still work — the 1.0.23 bug ' +
          'left it silently dead for the life of the window',
        timeout: 30_000,
      })
      .toContain(secondMarker);
  } finally {
    await closeCatalaseWithin(app);
  }
});
