import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { CONNECTED_TEXT } from '../fixtures/status';

/**
 * Slash commands in the chat input, including the freeze 1.0.2 fixed.
 *
 * THE FREEZE: typing a built-in slash command with NO folder open locked the whole window.
 * catalase-extras.js's custom-command cache set its value but never its timestamp, so the
 * 15s "don't re-check" window never held; every keystroke re-ran the fetch, which resolved
 * immediately and re-rendered, which re-ran it — an infinite microtask loop. One line fixed
 * it, which is exactly the kind of regression worth a standing guard.
 *
 * The guard proves the RENDERER IS STILL ALIVE rather than looking for UI state: a frozen
 * main thread can leave the last painted frame on screen, so a visible popup is not
 * evidence. Evaluating in the page requires the event loop to turn, so a bounded evaluate
 * is the real liveness check.
 */

async function ready(window: Page): Promise<void> {
  await new OnboardingModal(window).dismissIfPresent();
  await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: 60_000 });
}

/** Resolves false if the renderer does not answer within timeoutMs (i.e. it is wedged). */
async function rendererResponds(window: Page, timeoutMs = 8_000): Promise<boolean> {
  return Promise.race([
    window.evaluate(() => true).then(() => true).catch(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

test('typing a slash command with no folder open does not freeze the app', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  // Deliberately no folder: that is the condition the infinite loop needed.
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    expect(
      await window.locator('li.file-tree-entry').count(),
      'precondition: no workspace folder open'
    ).toBe(0);

    const input = window.locator('#chat-input');
    await input.click();
    // Typed character by character: the loop was re-triggered per keystroke.
    await input.type('/model', { delay: 60 });

    expect(
      await rendererResponds(window),
      'the renderer stopped responding while typing "/model" with no folder open — this is the 1.0.2 freeze'
    ).toBe(true);

    // And it must still be usable afterwards, not merely alive.
    await input.fill('');
    await input.type('/remember', { delay: 60 });
    expect(
      await rendererResponds(window),
      'the renderer stopped responding while typing "/remember" with no folder open'
    ).toBe(true);

    await expect(window.locator('#chat-input')).toHaveValue('/remember');
    await testInfo.attach('slash-no-folder', { body: await window.screenshot(), contentType: 'image/png' });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * `/model` — new in 1.0.2. Listing is asserted directly; switching is asserted only when
 * this machine actually has two models to switch between, since the catalogue depends on
 * what is installed and configured.
 */
test('/model lists the available models, and /model <name> switches', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);

    const selector = window.locator('#model-selector');
    const options = await selector.locator('option').evaluateAll((els) =>
      els.map((el) => ({ value: (el as HTMLOptionElement).value, label: el.textContent?.trim() ?? '' }))
    );
    test.skip(options.length === 0, 'no models are configured on this machine');

    const input = window.locator('#chat-input');
    const send = window.locator('#chat-form button[type="submit"]');

    // Submitted with the Send button, not Enter: typing "/" opens the slash-command popup,
    // which takes Enter to accept the highlighted command, so an Enter here fills the input
    // from the template instead of submitting. (That is the popup working as designed.)
    await input.click();
    await input.fill('/model');
    await send.click();

    // Handled locally: the reply is rendered into the transcript, no model is called.
    await expect(
      window.locator('#chat-messages'),
      '/model on its own should list what is available'
    ).toContainText(/available models|matches more than one|no model matches/i, { timeout: 20_000 });
    await testInfo.attach('model-list', { body: await window.screenshot(), contentType: 'image/png' });

    const current = await selector.inputValue();
    const other = options.find((o) => o.value && o.value !== current);
    test.skip(!other, 'only one model available, so switching cannot be checked');

    // The model's own id, which is unambiguous. A short name fragment is what a user would
    // type, but it often matches several models (e.g. "Claude" hits Sonnet, Opus and Haiku),
    // and the app then lists the candidates rather than guessing -- correct behaviour, and
    // the reason an earlier version of this test failed.
    const fragment = other!.value;
    await input.fill(`/model ${fragment}`);
    await send.click();

    await expect
      .poll(async () => selector.inputValue(), {
        message: `/model ${fragment} should change the selected model (was ${current})`,
        timeout: 20_000,
      })
      .toBe(other!.value);

    // An ambiguous query must list options instead of picking one at random.
    await input.fill('/model a');
    await send.click();
    await expect(window.locator('#chat-messages')).toContainText(
      /matches more than one|no model matches|available models/i,
      { timeout: 20_000 }
    );
  } finally {
    await closeCatalaseWithin(app);
  }
});
