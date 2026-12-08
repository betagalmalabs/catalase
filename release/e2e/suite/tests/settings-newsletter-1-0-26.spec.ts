import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';
import { stopBackendGracefully } from '../fixtures/backend';

/**
 * Settings changes in 1.0.26: the newsletter signup moved to the top and grew name fields,
 * and opening Settings during backend startup no longer throws.
 *
 * Three claims, from the delivered release notes:
 *   1. "The 'stay updated' email signup moved to the top of Settings… right under API Keys."
 *   2. "The signup form now asks for your first and last name… required before the
 *      Subscribe button will do anything."
 *   3. Opening Settings while the backend was still starting could throw "Cannot read
 *      properties of null (reading 'length')"; a not-yet-ready check now waits quietly.
 *
 * Claim 3 is the one with a real failure mode behind it, and it is also the one a test can
 * easily pretend to cover: open Settings on a warm app and nothing throws, because the
 * backend already answered. The test below stops the backend first so that Settings is
 * opened in the exact state that used to crash.
 */

const NEWSLETTER = {
  row: '#about-newsletter-row',
  firstName: '#about-newsletter-firstname',
  lastName: '#about-newsletter-lastname',
  email: '#about-newsletter-email',
  button: '#about-newsletter-btn',
  status: '#about-newsletter-status',
};

/** Header texts in the order the Settings panel renders them. */
async function sectionOrder(window: Page): Promise<string[]> {
  return window
    .locator('#settings-panel .settings-header')
    .evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ''));
}

/**
 * THE TWO DELIVERED DOCUMENTS DISAGREE ABOUT THIS, so the assertion is deliberately
 * narrower than either of them:
 *
 *   RELEASE_NOTES_1.0.26.md: "It's now its own section, 'Stay updated', right under API
 *                             Keys at the top."
 *   USER_GUIDE_1.0.26.md:    "API Keys is the second section, right under 'Stay updated'."
 *
 * Those are opposite orderings, so asserting either one would be asserting a coin toss. What
 * both documents do agree on — and what the change was actually for — is that the signup is
 * now at the TOP rather than buried under About. That is what this test holds the build to;
 * the real adjacency is recorded as an annotation so the report can say which document is
 * right rather than guessing.
 */
test('the Stay updated signup sits near the top of Settings, not under About', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const settings = new SettingsPanel(window);
    // Not the toolbar button -- see SettingsPanel.openForTest (B14, B16).
    await settings.openForTest();
    await expect(settings.panel).toBeVisible({ timeout: 20_000 });

    const headers = await sectionOrder(window);
    const indexOf = (pattern: RegExp): number => headers.findIndex((h) => pattern.test(h));

    const stayUpdated = indexOf(/stay updated/i);
    const apiKeys = indexOf(/api keys/i);
    const about = indexOf(/^about$/i);

    expect(stayUpdated, `no "Stay updated" section header found; saw: ${headers.join(' | ')}`).toBeGreaterThanOrEqual(0);
    expect(apiKeys, `no "API Keys" section header found; saw: ${headers.join(' | ')}`).toBeGreaterThanOrEqual(0);

    test.info().annotations.push({
      type: 'settings section order',
      description: headers.join(' | '),
    });
    test.info().annotations.push({
      type: 'Stay updated adjacency',
      description:
        stayUpdated < apiKeys
          ? 'above API Keys (matches USER_GUIDE_1.0.26.md, contradicts RELEASE_NOTES_1.0.26.md)'
          : 'below API Keys (matches RELEASE_NOTES_1.0.26.md, contradicts USER_GUIDE_1.0.26.md)',
    });

    // The claim both documents share: it is at the top now, not under About. Asserting a
    // relative position rather than an absolute index, because a new section added above
    // would break an index assertion without the claim having stopped being true.
    if (about >= 0) {
      expect(
        stayUpdated,
        `"Stay updated" should no longer sit below "About"; order was: ${headers.join(' | ')}`
      ).toBeLessThan(about);
    }

    // "At the top" should also mean within the first few sections, not merely above About.
    expect(
      stayUpdated,
      `"Stay updated" should be one of the first sections; order was: ${headers.join(' | ')}`
    ).toBeLessThan(3);
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('the signup form requires a first and last name before it will send anything', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const settings = new SettingsPanel(window);
    // Not the toolbar button -- see SettingsPanel.openForTest (B14, B16).
    await settings.openForTest();
    await expect(settings.panel).toBeVisible({ timeout: 20_000 });
    // 0.0.1-alpha made the sections collapsible and remembers which were closed. These
    // controls live inside the "Stay updated" section, so a collapsed section would hide
    // them and fail this test for a reason unrelated to the signup. See
    // SettingsPanel.expandSection.
    await settings.expandSection('Stay updated');

    await expect(window.locator(NEWSLETTER.row)).toBeVisible();
    await expect(window.locator(NEWSLETTER.firstName)).toBeVisible();
    await expect(window.locator(NEWSLETTER.lastName)).toBeVisible();
    await expect(window.locator(NEWSLETTER.email)).toBeVisible();

    // Email only, no names: must refuse, and must say which field it wants.
    await window.locator(NEWSLETTER.email).fill('tester@example.com');
    await window.locator(NEWSLETTER.button).click();
    await expect(window.locator(NEWSLETTER.status)).toContainText(/name/i, { timeout: 10_000 });

    // First name only: still refuses — the claim is BOTH names.
    await window.locator(NEWSLETTER.firstName).fill('Test');
    await window.locator(NEWSLETTER.button).click();
    await expect(window.locator(NEWSLETTER.status)).toContainText(/name/i, { timeout: 10_000 });

    // With both names the form proceeds to the send, which is expected to fail: the release
    // notes are explicit that portal.catalase.dev does not exist yet. The contract under
    // test is that it got PAST validation and reported the network failure honestly, so
    // either outcome below is correct and a silent no-op is not.
    await window.locator(NEWSLETTER.lastName).fill('Tester');
    await window.locator(NEWSLETTER.button).click();
    await expect(window.locator(NEWSLETTER.status)).toContainText(
      /subscrib|couldn't reach|could not reach|http \d+/i,
      { timeout: 20_000 }
    );
    await expect(window.locator(NEWSLETTER.status)).not.toContainText(/name/i);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The 1.0.26 fix, driven in the state that produced it.
 *
 * The backend is stopped first so the app is genuinely in its 'starting' state when Settings
 * opens — that is the whole point, since Model Routing's subscription-plan check only
 * crashed when it had no answer to read yet. The window is opened as early as the overlay
 * will accept the click.
 */
test('opening Settings while the backend is still starting does not throw', async () => {
  await stopBackendGracefully();

  const { app, window } = await launchCatalase();
  try {
    const pageErrors: string[] = [];
    window.on('pageerror', (error) => pageErrors.push(error.message));
    const consoleErrors: string[] = [];
    window.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });

    await new OnboardingModal(window).dismissIfPresent();

    const settings = new SettingsPanel(window);
    // Not the toolbar button -- see SettingsPanel.openForTest (B14, B16).
    await settings.openForTest();
    await expect(settings.panel).toBeVisible({ timeout: 20_000 });

    // Confirm the premise: we really did open it before the backend was ready. If the
    // backend happened to already be up, this test proved nothing, and says so rather than
    // passing quietly.
    const stateWhenOpened = await window.evaluate(() =>
      (window as unknown as { catalase: { backend: { getState: () => Promise<{ state: string }> } } }).catalase.backend.getState()
    );
    test
      .info()
      .annotations.push({ type: 'backend state when Settings opened', description: stateWhenOpened.state });

    // Let the routing rows render and the backend answer, so a late throw is also caught.
    await window.locator('#model-routing-body').waitFor({ state: 'attached', timeout: 20_000 });
    await window.waitForTimeout(5_000);

    const nullLength = [...pageErrors, ...consoleErrors].filter((message) =>
      /cannot read propert(y|ies) of null \(reading 'length'\)/i.test(message)
    );
    expect(
      nullLength,
      'opening Settings before the backend answered should not throw the 1.0.26 null-length error'
    ).toEqual([]);

    // Any uncaught renderer exception at all is a regression here, not just that one string.
    expect(
      pageErrors,
      `opening Settings during backend startup raised: ${pageErrors.join(' | ')}`
    ).toEqual([]);
  } finally {
    await closeCatalaseWithin(app);
  }
});
