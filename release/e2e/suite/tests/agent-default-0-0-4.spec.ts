import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * 0.0.4-alpha, Fix 3: the chat-mode dropdown opens on Agent instead of Chat.
 *
 * The release notes also imply (and the feature map states) that the choice is NOT
 * persisted. Both halves are asserted, so a later "remember my mode" change shows up as a
 * deliberate test edit rather than a silent behaviour change.
 */
test('0.0.4: the chat-mode dropdown opens on Agent, and the choice is not remembered', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);

  const first = await launchCatalase();
  try {
    await new OnboardingModal(first.window).dismissIfPresent();
    const mode = first.window.locator('#chat-mode');
    await expect(mode).toBeVisible({ timeout: 30_000 });
    await expect(mode, 'Agent should be selected on first render').toHaveValue('agent');

    // Agent mode's second dropdown must be showing, not hidden, from the first frame.
    const permission = first.window.locator('select').filter({ hasText: /Ask before every change|Ask only for risky/i }).first();
    await expect(permission, 'the agent permission dropdown should be visible by default').toBeVisible();

    await mode.selectOption('chat');
    await expect(mode).toHaveValue('chat');
  } finally {
    await closeCatalaseWithin(first.app);
  }

  const second = await launchCatalase();
  try {
    await new OnboardingModal(second.window).dismissIfPresent();
    await expect(
      second.window.locator('#chat-mode'),
      'the previous launch chose Chat; 0.0.4 does not persist it, so Agent returns'
    ).toHaveValue('agent');
  } finally {
    await closeCatalaseWithin(second.app);
  }
});
