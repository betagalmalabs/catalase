import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { ChatPanel } from '../page-objects/ChatPanel';
import { CONNECTED_TEXT } from '../fixtures/status';

/**
 * 0.0.5-alpha.1: the Inject now / Queue next turn buttons are gone, Stop works.
 *
 * Static half (no model needed): the removed buttons are absent, Stop exists and is disabled
 * while idle. Live half (@live-ai, uses the local Ollama model): Stop becomes enabled while a
 * turn runs, ends that turn, and does so without dropping the connection.
 */

test('0.0.5: the composer has no Inject now / Queue next turn buttons, and Stop is idle-disabled', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    await expect(chat.status).toContainText(CONNECTED_TEXT, { timeout: 90_000 });

    await expect(window.getByRole('button', { name: /Inject now/i })).toHaveCount(0);
    await expect(window.getByRole('button', { name: /Queue next turn/i })).toHaveCount(0);
    await expect(window.locator('.chat-postinput-actions')).toHaveCount(0);
    await expect(window.locator('#chat-queued-indicator')).toHaveCount(0);

    const stop = window.locator('#xe-stop-btn');
    await expect(stop, 'Stop should exist next to Send').toHaveCount(1);
    await expect(stop, 'nothing is running, so Stop is disabled').toBeDisabled();
    await testInfo.attach('composer-idle', { body: await window.screenshot(), contentType: 'image/png' });
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('@live-ai 0.0.5: Stop is enabled while a turn runs and ends it without dropping the connection', async ({}, testInfo) => {
  testInfo.setTimeout(480_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    await expect(chat.status).toContainText(CONNECTED_TEXT, { timeout: 90_000 });
    await chat.setMode('chat');
    await expect(chat.askInput).toBeEnabled({ timeout: 120_000 });

    const stop = window.locator('#xe-stop-btn');
    await chat.askInput.fill('Write a very long, detailed essay of at least 2000 words about the history of the bicycle.');
    await chat.sendButton.click();

    await expect(stop, 'Stop should light up while the turn is running').toBeEnabled({ timeout: 60_000 });
    await testInfo.attach('stop-enabled', { body: await window.screenshot(), contentType: 'image/png' });

    await stop.click();
    await expect(stop, 'after Stop the turn should end and Stop go idle').toBeDisabled({ timeout: 60_000 });
    await expect(chat.askInput, 'the composer must be usable again').toBeEnabled({ timeout: 30_000 });
    await expect(chat.status, 'a surgical cancel must not drop the connection').toContainText(CONNECTED_TEXT, { timeout: 30_000 });
    await testInfo.attach('after-stop', { body: await window.screenshot(), contentType: 'image/png' });
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('@live-ai 0.0.5: Enter while a turn runs shows an inject chip that is not left on "sending…"', async ({}, testInfo) => {
  testInfo.setTimeout(480_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    await expect(chat.status).toContainText(CONNECTED_TEXT, { timeout: 90_000 });
    await chat.setMode('chat');
    await expect(chat.askInput).toBeEnabled({ timeout: 120_000 });

    await chat.askInput.fill('Write a very long, detailed essay of at least 2000 words about the history of the bicycle.');
    await chat.sendButton.click();
    await expect(window.locator('#xe-stop-btn')).toBeEnabled({ timeout: 60_000 });

    await chat.askInput.fill('Also mention the word pineapple at the end.');
    await chat.askInput.press('Enter');

    const chip = window.locator('.chat-inject-chip').first();
    await expect(chip, 'an inject chip should appear').toBeVisible({ timeout: 30_000 });
    await expect(chip.locator('.chat-inject-chip-status'), 'the ack must move the chip off "sending…"').not.toHaveText(/sending/i, { timeout: 30_000 });
    await testInfo.attach('inject-chip', { body: await window.screenshot(), contentType: 'image/png' });
    await window.locator('#xe-stop-btn').click();
  } finally {
    await closeCatalaseWithin(app);
  }
});
