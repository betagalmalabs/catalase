import type { Page } from '@playwright/test';

/**
 * Settings overlay (`#settings-overlay`), opened via the ⚙ Settings toolbar button.
 *
 * Substantially expanded in Catalase 0.0.4 — in 0.0.1 this panel exposed only API-key
 * fields plus a few editor preferences (see build/artifacts/discovery/settings-dom.html).
 * It now also carries an Ollama section that can list and PULL models from inside the app,
 * a per-provider "test this key" action, and privacy/budget preference controls backed by
 * a real on-disk preferences file.
 *
 * Selector ids taken from the 0.0.4 renderer bundle
 * (resources/app.asar -> renderer/dist/assets/index-*.js) and confirmed against the
 * running app — see documents/Findings.md, "0.0.4 assessment".
 */
export class SettingsPanel {
  constructor(private readonly window: Page) {}

  get toggleButton() {
    return this.window.locator('#settings-toggle');
  }

  get overlay() {
    return this.window.locator('#settings-overlay');
  }

  get panel() {
    return this.window.locator('#settings-panel');
  }

  get closeButton() {
    return this.window.locator('#settings-close');
  }

  /**
   * Opens Settings the one way that still works on this build.
   *
   * USE THIS in any test that merely NEEDS Settings open rather than being about how it is
   * opened, so one blocked route is reported once (by the test that owns it) instead of
   * once per spec that happened to use it.
   *
   * Route table, re-measured on 0.0.1-alpha:
   *
   *   toolbar button click   STILL BLOCKED - #zen-exit-btn is laid out over the top-right
   *                          corner of the window in every layout mode and intercepts the
   *                          pointer (B14, guarded in tests/view-modes-1-0-27.spec.ts).
   *                          Unchanged from 1.0.27: the stylesheet still has no
   *                          `.zen-exit-btn[hidden] { display: none }` companion rule
   *   Preferences > Settings FIXED in 0.0.1-alpha - the renderer's dispatch map gained
   *                          "menu:toggleSettings":()=>Su("settings") (B16 closed; the
   *                          live regression test is in tests/menu-commands.spec.ts)
   *   Ctrl+Shift+,           FIXED by the same change - the accelerator was already
   *                          registered in main/menu.js and Electron resolves it itself,
   *                          so the renderer handler is all that was missing. (The
   *                          renderer's own `event.key === ','` fallback is still wrong -
   *                          with Shift held the key is '<' - but it no longer matters)
   *   /config in chat        works
   *   focus + Enter          works
   *
   * Kept on focus+Enter rather than switched to the now-working menu: it stays correct
   * whichever of the two routes regresses next, and a page object should not be the thing
   * that decides which fix to trust.
   *
   * Focus-then-Enter is used here rather than `/config` because it is synchronous, needs no
   * backend turn, and leaves no message in the conversation. It is a real path - keyboard
   * users reach the button this way - and it dispatches the button's own activation,
   * bypassing only the pointer hit-testing that B14 breaks.
   */
  async openForTest(): Promise<void> {
    await this.toggleButton.focus();
    await this.window.keyboard.press('Enter');
    await this.panel.waitFor({ state: 'visible', timeout: 20_000 });
  }

  // --- editor / privacy / budget preferences (persisted to
  // %APPDATA%/Catalase/catalase-preferences.json via preferences:setSection) ---

  get themeSelect() {
    return this.window.locator('#pref-theme');
  }

  get fontSizeInput() {
    return this.window.locator('#pref-font-size');
  }

  get tabSizeInput() {
    return this.window.locator('#pref-tab-size');
  }

  get inlineCompletionCheckbox() {
    return this.window.locator('#pref-inline-completion');
  }

  /** Privacy > "local only mode" — forces every request to the local Ollama model. */
  get localOnlyCheckbox() {
    return this.window.locator('#pref-local-only');
  }

  get budgetCapInput() {
    return this.window.locator('#pref-budget-cap');
  }

  // --- Ollama section (new in 0.0.4) ---

  get ollamaStatusText() {
    return this.window.locator('#ollama-status-text');
  }

  get ollamaModelList() {
    return this.window.locator('#ollama-model-list');
  }

  get ollamaPullInput() {
    return this.window.locator('#ollama-pull-input');
  }

  get ollamaPullButton() {
    return this.window.locator('#ollama-pull-btn');
  }

  get ollamaPullStatus() {
    return this.window.locator('#ollama-pull-status');
  }

  // --- Claude Code CLI section (new in 0.0.4) ---

  get claudeCodeCliStatusText() {
    return this.window.locator('#claude-code-cli-status-text');
  }

  get claudeCodeCliRecheckButton() {
    return this.window.locator('#claude-code-cli-recheck-btn');
  }

  /**
   * Opens Settings. Delegates to openForTest(), which explains why the toolbar button
   * cannot simply be clicked on this build (B14) and why the menu item is not an
   * alternative either (B16).
   */
  /**
   * Makes sure a Settings section is EXPANDED before a test reads its body.
   *
   * 0.0.1-alpha made the sections collapsible and remembers which ones the user closed
   * (`catalase.settingsCollapsed.v1`). A collapsed section's body lives inside
   * `.settings-section-content[hidden]`, so it is genuinely not visible and
   * `expect(body).toBeVisible()` fails -- correctly, but for a reason unrelated to whatever
   * the test is actually about. The collapsed set survives a restart, so one earlier run
   * (a test, or the user) closing a section is enough to break every later spec that reads
   * it.
   *
   * Call this in any test that reads a section body. It is a no-op when the section is
   * already open, and when the section or its header cannot be found it leaves the test's
   * own assertion to produce the failure message.
   *
   * `label` is matched against the header's own <span> text, e.g. 'Local inference backend'.
   */
  async expandSection(label: string): Promise<void> {
    await this.window
      .evaluate((wanted) => {
        const panel = document.getElementById('settings-panel');
        if (!panel) return;
        const header = [...panel.querySelectorAll('.settings-header')].find(
          (h) => h.querySelector('span')?.textContent?.trim() === wanted
        ) as HTMLElement | undefined;
        if (!header) return;
        if (header.getAttribute('aria-expanded') === 'false') header.click();
      }, label)
      .catch(() => {
        /* nothing to expand, or the panel is not open yet */
      });
    await this.window.waitForTimeout(400);
  }

  async open(): Promise<void> {
    await this.openForTest();
  }

  async close(): Promise<void> {
    await this.closeButton.click();
  }
}
