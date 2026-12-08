import type { Page } from '@playwright/test';

/**
 * Bottom terminal panel (`#terminal-panel`), an xterm.js widget backed by a real
 * node-pty shell in the main process.
 *
 * New in 0.0.4: interactive-prompt detection. The main process watches the PTY's own
 * output for known prompt shapes (y/n, inquirer "? ", password, "press any key", …) plus
 * a 400ms quiet period, then pushes `terminal:promptDetected` to the renderer, which
 * shows `⚠ Waiting for input: "<matched text>"` in `.terminal-prompt-banner`. Any input
 * written to the terminal clears it again (`terminal:promptResolved`).
 *
 * Also relevant to 0.0.1's headline bug: the shell is still spawned by bare name
 * (`powershell.exe`, resolved via PATH) in `main/terminal.js`, so the "Could not start a
 * shell" failure documented in 0.0.1 has NOT been fixed at the root — it simply hasn't
 * reproduced. `terminalFailedToStart` below is the guard for it.
 */
export class TerminalPanel {
  constructor(private readonly window: Page) {}

  get panel() {
    return this.window.locator('#terminal-panel');
  }

  /** xterm's rendered rows — read terminal output from here. */
  get screen() {
    return this.panel.locator('.xterm-screen');
  }

  /** `⚠ Waiting for input: "…"` banner. Hidden unless a prompt was detected. */
  get promptBanner() {
    return this.panel.locator('.terminal-prompt-banner');
  }

  /** The 0.0.1 shell-spawn failure text, wherever it surfaces. */
  get terminalFailedToStart() {
    return this.window.getByText(/Failed to start a terminal|Could not start a shell/i);
  }

  /**
   * Types into the terminal. xterm listens on a hidden textarea, so focus the screen
   * first and then use real keyboard events rather than trying to `.fill()` anything.
   */
  async type(text: string): Promise<void> {
    await this.screen.click();
    await this.window.keyboard.type(text);
  }

  async run(command: string): Promise<void> {
    await this.type(command);
    await this.window.keyboard.press('Enter');
  }

  async text(): Promise<string> {
    return (await this.screen.innerText()).replace(/\u00a0/g, ' ');
  }
}
