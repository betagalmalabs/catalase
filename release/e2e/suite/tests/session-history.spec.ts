import { test, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCatalase, closeCatalaseWithin, stubOpenFolderDialog } from '../fixtures/electron-app';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SessionHistoryPanel } from '../page-objects/SessionHistoryPanel';
import { CONNECTED_TEXT, CONNECT_TIMEOUT_MS } from '../fixtures/status';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');

/**
 * "🕑 Conversations" / Session History — entirely new in 0.0.4.
 *
 * Chat sessions are per-workspace and persistent: the list comes from a `list_sessions`
 * message over the chat WebSocket, a single conversation's turns are fetched with
 * `GET /session/history?root=…&session_id=…&limit=…`, and the overlay also offers rename,
 * archive, fork-from-turn and rewind-to-turn.
 *
 * SCOPE NOTE — what is deliberately NOT tested here, and why. A session id is created
 * LAZILY, on the first chat turn, and stored in `localStorage` under
 * `catalase.sessionId.<workspace root>`. Verified by probing: after launching, opening a
 * folder and opening this overlay, localStorage holds only
 * `catalase.onboarding.completed` and the list reads "No conversations yet." So every
 * session operation worth testing — creation, rename, archive, fork, rewind — needs a real
 * conversation behind it, which means real model calls. Those belong with the `@live-ai`
 * set and are listed as an open item in plan/Test-Plan.md.
 *
 * An earlier version of this file asserted a session id existed straight after folder-open.
 * It failed for exactly the reason above; it is recorded here so the next person does not
 * re-derive it.
 *
 * What is left is still worth guarding: the overlay opens, carries its controls, is
 * workspace-scoped, and renders a sane empty state rather than breaking on no data.
 */

test('the Conversations overlay opens and closes', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const sessions = new SessionHistoryPanel(window);

    // The overlay host is always in the DOM; `hidden` lives on the panel inside it.
    await expect(sessions.panel).toBeHidden();
    await sessions.open();
    await expect(sessions.panel).toBeVisible();

    // The controls the rest of the feature hangs off should all be present.
    await expect(sessions.searchInput).toBeVisible();
    await expect(sessions.newSessionButton).toBeVisible();
    await expect(sessions.showArchivedCheckbox).toBeAttached();

    await sessions.close();
    await expect(sessions.panel).toBeHidden();
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The contract is that the panel RENDERS — an empty state or a real list — rather than
 * erroring or staying blank. It is not that the machine has no history.
 *
 * This used to assert "No conversations yet" literally, which held only until something on
 * the machine created a conversation. On 1.0.22 it timed out for exactly that reason: the
 * screenshot tooling had run real chat turns, so the history was no longer empty and the
 * test failed for a fact about the machine rather than anything about the build. The
 * `list_sessions` round-trip it actually guards is just as well covered by "the panel shows
 * either state, and never an error".
 */
test('the Conversations overlay renders its list or an empty state, not an error', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: CONNECT_TIMEOUT_MS });

    const workspace = new WorkspacePanel(window);
    await stubOpenFolderDialog(app, FIXTURE_FOLDER);
    await workspace.openFolder();
    await expect(workspace.fileTreeItem('README.txt')).toBeVisible({ timeout: 15_000 });

    const sessions = new SessionHistoryPanel(window);
    await sessions.open();

    // The list is populated from a `list_sessions` round-trip over the WebSocket, so this
    // also confirms that request succeeds rather than leaving the panel blank or erroring.
    // Either outcome is correct; "nothing at all" is not.
    await expect
      .poll(async () => (await sessions.list.innerText().catch(() => '')).trim().length, {
        message: 'the Conversations list should render something once list_sessions returns',
        timeout: 20_000,
      })
      .toBeGreaterThan(0);
    await expect(sessions.panel).not.toContainText(/error|failed|unreachable/i);
  } finally {
    await closeCatalaseWithin(app);
  }
});
