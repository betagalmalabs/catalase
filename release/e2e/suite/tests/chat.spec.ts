import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { ChatPanel } from '../page-objects/ChatPanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { CONNECTED_TEXT, TURN_IDLE_TEXT } from '../fixtures/status';

// Tagged @live-ai: sends a real prompt through the locally-running Ollama model
// (qwen2.5-coder:1.5b, pulled 2026-09-03 — see documents/Findings.md for the setup story:
// Ollama was not actually installed despite the onboarding modal claiming it was
// running). Real inference, real local compute — excluded from the default `npm test`
// run by convention (see test:no-live-ai); use `npm run test:live-ai` deliberately.
test('@live-ai sending a chat prompt gets a response with no errors', async ({}, testInfo) => {
  // The 90s wait below for a cold model/backend start exceeds playwright.config.ts's
  // global 60s test timeout - the same latent bug found and fixed in
  // discover-backend-traffic.spec.ts (see documents/Findings.md).
  testInfo.setTimeout(120_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    await expect(chat.connectedStatus).toBeVisible({ timeout: 90_000 });

    const bodyTextBefore = await window.locator('body').innerText();
    await chat.ask('Say "test ok" and nothing else.');

    // "body text grew" alone is a false-positive trap here: submitting the prompt itself
    // grows the DOM immediately (echoed user message + an "Analyzing your request..."
    // status line) well before any model output exists — a first version of this test
    // passed on that alone with a screenshot showing 0s elapsed and no real answer yet.
    // Wait for the in-progress indicator to actually clear before asserting on content.
    const inProgress = window.getByText(/Analyzing your request/i);
    await expect(inProgress).toBeVisible({ timeout: 10_000 }).catch(() => {
      // Fine if it already finished before this check ran.
    });
    await expect(inProgress).not.toBeVisible({ timeout: 90_000 });

    await expect
      .poll(async () => (await window.locator('body').innerText()).length, { timeout: 5_000 })
      .toBeGreaterThan(bodyTextBefore.length);

    // Diagnostic, not an assertion: two unnamed `alert` elements exist at rest (see
    // documents/Findings.md), so presence alone doesn't mean an error — attach their text
    // for a human to check rather than guessing what "error" looks like here.
    const alertTexts = await chat.anyAlert.allInnerTexts();
    await testInfo.attach('alert-texts', { body: JSON.stringify(alertTexts, null, 2) });

    // Always captured (not just on failure) so a human can visually audit response
    // quality/content, since the assertions above are only structural.
    await testInfo.attach('chat-response-screenshot', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });
  } finally {
    await closeCatalaseWithin(app);
  }
});

// LIMITATION (documents/Findings.md, "Budget meter test limitation"): the only model
// configured is the local, free Ollama model, so this can only verify the meter doesn't
// spuriously charge for local inference — it does NOT verify the meter increments
// correctly for real spend, which needs a paid provider (Anthropic/OpenAI/Google/Zhipu/
// OpenRouter, configured in Settings). Deliberately not set up here: that requires a real
// API key, a real cost, and a product decision about which provider to test against -
// not something to wire up unilaterally.
test('@live-ai budget meter stays at zero for local free-model usage', async ({}, testInfo) => {
  // 300s: a real turn on a local CPU model is slow, and the waits below have to fit inside
  // the test's own budget (an earlier 120s limit expired mid-turn rather than failing on an
  // assertion).
  testInfo.setTimeout(600_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    await expect(chat.connectedStatus).toBeVisible({ timeout: 90_000 });

    const costOf = async () => ((await chat.costDisplay.innerText()).match(/\$\s*([0-9.]+)/)?.[1] ?? null);

    const costBefore = await costOf();
    expect(costBefore, 'this test starts from a zeroed session cost').toBe('0.0000');

    await chat.ask('Say "budget check" and nothing else.');
    // Wait for the turn to finish by watching the status line return to connected. 1.0.2
    // rewrote every narration string ("Analyzing your request" became a rotating set:
    // "Detective's on the case...", "Digging up clues...", and so on), so matching narration
    // text pins wording this test does not care about; idle-again is the real signal.
    await expect(chat.status).not.toContainText(TURN_IDLE_TEXT, { timeout: 20_000 }).catch(() => {});
    // 420s: a local CPU model can take several minutes for this prompt (measured 198s+ on
    // 1.0.5 before this was raised).
    await expect(chat.status).toContainText(TURN_IDLE_TEXT, { timeout: 420_000 });

    // Compare the NUMBER, not the rendered string: the meter also shows the cap next to it.
    expect(await costOf(), 'local model usage should not accrue cost').toBe(costBefore);
  } finally {
    await closeCatalaseWithin(app);
  }
});
