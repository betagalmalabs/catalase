import type { Page } from '@playwright/test';

/**
 * Left-panel "Agent Activity" scheduled jobs section (e.g. periodic "VCM Snapshot").
 * Selectors from aria-snapshot.yaml (2026-09-03). See ChatPanel.ts for the caveat on the
 * two ambiguous "Dismiss" buttons — this panel's is `.first()`.
 */
export class AgentActivityPanel {
  constructor(private readonly window: Page) {}

  get scheduledJobsList() {
    return this.window.getByText('Agent Activity').locator('..').getByRole('list');
  }

  get vcmSnapshotItem() {
    return this.window.getByText(/VCM Snapshot/);
  }

  get resumeButton() {
    return this.window.getByRole('button', { name: 'Resume', exact: true });
  }

  get dismissButton() {
    return this.window.getByRole('button', { name: 'Dismiss' }).first();
  }
}
