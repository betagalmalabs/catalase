import { CONNECTED_TEXT } from '../fixtures/status';
import type { Page } from '@playwright/test';

/**
 * Right-panel AI chat. Selectors from aria-snapshot.yaml (2026-09-03).
 *
 * CAVEAT: the accessibility tree has TWO unnamed "Dismiss" buttons — one for the
 * Agent Activity scheduled-job banner (left panel), one for the chat session-resume
 * banner (right panel). There's no unique accessible name to tell them apart, so this
 * uses DOM order (.first()/.last()) based on the current left-panel/right-panel layout.
 * If the layout changes, re-run `npm test -- discover-selectors` and re-verify order
 * before trusting these.
 */
export class ChatPanel {
  constructor(private readonly window: Page) {}

  get askInput() {
    return this.window.getByRole('textbox', { name: /Ask Catalase/i });
  }

  get sendButton() {
    return this.window.getByRole('button', { name: 'Send' });
  }

  /**
   * Chat / Agent / Plan, as one select (`#chat-mode`).
   *
   * Until 1.0.22 this was an "Agent mode" CHECKBOX plus a separate permission dropdown that
   * carried Plan as one of its options. 1.0.22 collapsed all three into a single top-level
   * control, and `#chat-agent-checkbox` no longer exists in the build — anything still
   * reaching for it is reaching for a control that was removed.
   *
   * Values: `chat`, `agent`, `plan`.
   */
  get modeSelect() {
    return this.window.locator('#chat-mode');
  }

  async setMode(mode: 'chat' | 'agent' | 'plan'): Promise<void> {
    await this.modeSelect.selectOption(mode);
  }

  /** Options: Ask anything / Explain / Refactor / Debug / Generate tests / Document */
  get helpKindCombobox() {
    return this.window.getByRole('combobox', { name: 'What kind of help do you want?' });
  }

  /** Options: Manual / Auto / Edit Automatically / Plan */
  get permissionModeCombobox() {
    return this.window.getByRole('combobox', { name: 'Permission mode' });
  }

  get budgetText() {
    return this.window.getByText('$0.0000 /'); // brittle: only matches the zero-spend state
  }

  /** General cost-so-far display, any value — use this instead of `budgetText` when the
   * spend might not be zero. */
  get costDisplay() {
    return this.window.getByText(/\$[\d.]+\s*\//);
  }

  /**
   * The status line, which is also this suite's readiness signal for the backend.
   *
   * Matched with a word-boundary regex rather than exact text because 1.0.2 rewrote this
   * line: it is now an emoji icon span plus a text span ("✅ Connected"), where 1.0.0
   * rendered the bare lowercase word. An exact-text match silently stopped resolving on
   * every launch in the suite.  also keeps "disconnected" from matching, and 1.0.2's
   * disconnect wording ("Connection dropped — retrying…") does not contain the word
   * at all.
   */
  get connectedStatus() {
    return this.window.locator('#chat-status').filter({ hasText: CONNECTED_TEXT });
  }

  /** Raw status line, for tests asserting a specific non-connected state. */
  get status() {
    return this.window.locator('#chat-status');
  }

  get settingsButton() {
    return this.window.getByRole('button', { name: /Settings/ });
  }

  get marketplaceButton() {
    return this.window.getByRole('button', { name: /Marketplace/ });
  }

  /** Session-resume banner in the chat panel, not the Agent Activity one. */
  get resumeSessionButton() {
    return this.window.getByRole('button', { name: 'Resume session' });
  }

  get sessionDismissButton() {
    return this.window.getByRole('button', { name: 'Dismiss' }).last();
  }

  /** Any error/notification alert currently visible anywhere in the window. */
  get anyAlert() {
    return this.window.getByRole('alert');
  }

  async ask(prompt: string): Promise<void> {
    await this.askInput.fill(prompt);
    await this.sendButton.click();
  }
}
