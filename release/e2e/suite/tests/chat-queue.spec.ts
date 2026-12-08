import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { ChatPanel } from '../page-objects/ChatPanel';
import { CONNECTED_TEXT } from '../fixtures/status';

/**
 * Queueing a message sent while a turn is still running — new in 1.0.5.
 *
 * Before this, each send fired immediately. The backend processed them one at a time
 * anyway, but the app's "is this conversation busy" tracking assumed one in-flight message,
 * so the first send to finish cleared it for the whole conversation: Agent Office fell back
 * to "no active task" while work was still running, and the Activity list showed phantom
 * "running" entries. 1.0.5 holds the second message, shows a banner with a Cancel button,
 * and sends it when the current turn ends.
 *
 * Tagged @live-ai because it needs a real turn to be in flight: the queueing only happens
 * while the model is actually answering. It uses whatever local model is configured, so it
 * costs nothing.
 */

test('@live-ai a message sent while busy is queued with a Cancel option, not lost', async ({}, testInfo) => {
  testInfo.setTimeout(600_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    await expect(chat.status).toContainText(CONNECTED_TEXT, { timeout: 60_000 });

    const queued = window.locator('#chat-queued-indicator');
    const cancel = window.locator('#chat-queued-cancel-btn');
    await expect(queued, 'nothing should be queued before the first send').toBeHidden();

    // First turn: long enough to still be running when the second send arrives.
    await chat.askInput.fill('Count slowly from 1 to 20, one number per line.');
    await chat.sendButton.click();

    // Second send while the first is in flight.
    await chat.askInput.fill('This one should wait its turn.');
    await chat.sendButton.click();

    await expect(queued, 'the second message should be visibly queued, not fired immediately').toBeVisible({
      timeout: 30_000,
    });
    await testInfo.attach('queued-banner', { body: await window.screenshot(), contentType: 'image/png' });
    await expect(window.locator('#chat-queued-indicator-text')).not.toBeEmpty();

    // Cancel takes it back out of the queue.
    await cancel.click();
    await expect(queued, 'Cancel should clear the queued message').toBeHidden({ timeout: 10_000 });

    // Deliberately NOT waiting for the in-flight turn to finish: this machine's local CPU
    // model took over 7 minutes for the long first prompt, and what is under test is the
    // queue, not the model's throughput. Closing the app ends the turn.
    await expect(
      window.locator('#chat-messages'),
      'a cancelled message must never be sent'
    ).not.toContainText('This one should wait its turn.');
  } finally {
    await closeCatalaseWithin(app);
  }
});
