import type { Page } from '@playwright/test';

/**
 * "🕑 Conversations" overlay (`#session-history-overlay`) — entirely new in 0.0.4.
 *
 * Backed by WebSocket messages to the ai-backend (`create_session`, `list_sessions`,
 * `rename_session`, `archive_session`, `fork_from_turn`, `rewind_to_turn`) plus
 * `GET /session/history?root=…&session_id=…&limit=…` for a single conversation's turns.
 * Sessions are per-workspace: the list is keyed by the open folder's root, and the active
 * session id is persisted in localStorage under `catalase.sessionId.<root>`.
 */
export class SessionHistoryPanel {
  constructor(private readonly window: Page) {}

  get toggleButton() {
    return this.window.locator('#session-history-toggle');
  }

  get overlay() {
    return this.window.locator('#session-history-overlay');
  }

  get panel() {
    return this.window.locator('#session-history-panel');
  }

  get closeButton() {
    return this.window.locator('#session-history-close');
  }

  get searchInput() {
    return this.window.locator('#session-history-search');
  }

  get newSessionButton() {
    return this.window.locator('#session-history-new-btn');
  }

  get showArchivedCheckbox() {
    return this.window.locator('#session-history-show-archived');
  }

  get list() {
    return this.window.locator('#session-history-list');
  }

  get items() {
    return this.list.locator('li');
  }

  async open(): Promise<void> {
    await this.toggleButton.click();
    await this.panel.waitFor({ state: 'visible' });
  }

  async close(): Promise<void> {
    await this.closeButton.click();
  }
}
