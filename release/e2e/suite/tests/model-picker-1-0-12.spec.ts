import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { waitForBackendReady } from '../fixtures/backend';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * The tiered Model picker, 1.0.12's headline change.
 *
 * The reported problem: once OpenRouter's real catalogue was wired in, the Model dropdown
 * merged all 100+ of its models in whether or not you had an OpenRouter key, burying the
 * handful you can actually use. 1.0.12 replaces the flat `<select>` with a popover that
 * splits entries into an always-visible Tier 1 (usable now) and a collapsed "Needs setup"
 * Tier 2, and keeps the OpenRouter catalogue collapsed to a single "auto" entry until a key
 * exists.
 *
 * Read-only by design. None of these tests write an API key: the assertions are about the
 * NO-KEY state, which is the state the bug was reported in, and saving a real key into the
 * tester's own profile to check the other half is not something a black-box suite should do
 * uninvited. What the no-key case cannot prove is called out in the test that needs it.
 *
 * Selector names come from the shipped renderer bundle (`model-picker-*`), confirmed against
 * the running app.
 */

const PICKER_BTN = '.model-picker-btn';
const POPOVER = '.model-picker-popover';
const ROW = '.model-picker-row';
const TIER_HEADER = '.model-picker-tier-header';

async function ready(window: Page): Promise<void> {
  await new OnboardingModal(window).dismissIfPresent();
  await expect(window.locator('#global-toolbar')).toBeVisible({ timeout: 30_000 });
  // The picker populates from /ollama/models and the key list, so it is briefly empty.
  await expect(window.locator(PICKER_BTN)).toBeVisible({ timeout: 30_000 });
  // And then wait for the BACKEND, not just the UI. The renderer is interactive from the
  // first frame while the backend is still unpacking, so every element above can be visible
  // while a fetch to 127.0.0.1:7432 still fails. One test here calls the backend directly
  // and failed inside that window on 1.0.26 with a bare "TypeError: Failed to fetch".
  await waitForBackendReady(window);
}

async function openPicker(window: Page): Promise<void> {
  await window.locator(PICKER_BTN).click();
  await expect(window.locator(POPOVER)).toBeVisible({ timeout: 10_000 });
  await settle(window);
}

/**
 * Wait for the picker to stop growing before counting anything.
 *
 * The popover is visible long before it is populated: rows arrive from `/ollama/models` and
 * `/coding-plans` after it opens. Counting on `toBeVisible()` alone measured 6 rows on a
 * picker that settles at over 500 -- a false PASS on the exact assertion this file exists to
 * make. Poll until the count repeats.
 */
async function settle(window: Page): Promise<number> {
  // Two equal readings a second apart is NOT enough. The groups arrive from different
  // sources: local models land fast, but `/coding-plans` probes each CLI by spawning it, so
  // its ~500 rows can arrive several seconds later, in one jump. A capture run using the
  // weaker rule reported the picker "settled" at 18 rows on a picker that reaches 514 - the
  // same shape of false reading that made this file's first version pass at 6.
  //
  // So: require the count to hold steady across several consecutive polls AND refuse to
  // settle before a minimum time has passed, whichever is later.
  const MIN_WAIT_MS = 10_000;
  const STABLE_POLLS = 4;
  const started = Date.now();
  let last = -1;
  let stable = 0;

  for (let i = 0; i < 40; i++) {
    const n = await window.locator(`${POPOVER} ${ROW}`).count();
    stable = n === last ? stable + 1 : 0;
    last = n;
    if (n > 0 && stable >= STABLE_POLLS && Date.now() - started >= MIN_WAIT_MS) return n;
    await window.waitForTimeout(1_000);
  }
  return last;
}

test('the model picker opens as a tiered popover, not a flat list', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    await openPicker(window);

    const tier2 = window.locator(TIER_HEADER);
    expect(await tier2.count(), 'a "Needs setup" tier header should exist').toBeGreaterThan(0);
    await expect(tier2.first(), 'Tier 2 must start collapsed').toHaveAttribute('aria-expanded', 'false');
    await expect(tier2.first()).toContainText(/needs setup/i);

    await testInfo.attach('picker-collapsed', { body: await window.screenshot(), contentType: 'image/png' });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The half of the fix that works: the DIRECT OpenRouter catalogue is not merged in.
 *
 * `/openrouter/models` answers with a full catalogue whether or not a key exists, so the
 * gating is the renderer's job. Proving the catalogue is large is what stops this being a
 * tautology about an empty backend. The group's own rows (the built-in providers' models) grew
 * past a fixed 20 -- 30 against a 471-model catalogue on CI -- so the limit is a quarter of the
 * catalogue: an expanded catalogue would be all of it, a collapsed one a small fraction.
 */
test('without a key, the OpenRouter catalogue is not expanded into the API-key group', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);

    // listKeys() returns a SLOT for every provider whether or not a key is saved, so the
    // slot's own truthiness says nothing -- read `configured`. Getting this wrong skipped
    // this test silently on a machine that had no keys at all.
    const keys = await window.evaluate(() => (window as any).catalase.settings.listKeys());
    test.skip(
      Boolean(keys?.openrouter?.configured),
      'an OpenRouter key is configured on this machine, so the no-key state cannot be observed'
    );

    const catalogue = await window.evaluate(async () => {
      const res = await fetch('http://127.0.0.1:7432/openrouter/models');
      return (await res.json()).models.length;
    });
    expect(catalogue, 'the backend should still be offering a big OpenRouter catalogue').toBeGreaterThan(50);

    await openPicker(window);
    const apiKeyGroup = await window.evaluate(() => {
      const pop = document.querySelector('.model-picker-popover');
      if (!pop) return -1;
      let counting = false;
      let n = 0;
      for (const el of Array.from(pop.querySelectorAll('.model-picker-group-label, .model-picker-row'))) {
        if (el.classList.contains('model-picker-group-label')) {
          counting = /cloud \(api key\)/i.test(el.textContent || '');
        } else if (counting) n++;
      }
      return n;
    });

    testInfo.annotations.push({
      type: 'measured',
      description: `OpenRouter catalogue ${catalogue} models; "Cloud (API Key)" group holds ${apiKeyGroup} rows`,
    });
    expect(
      apiKeyGroup,
      `the API-key group holds ${apiKeyGroup} rows against a ${catalogue}-model catalogue - it must stay collapsed to a few rows per provider without a key`
    ).toBeLessThan(Math.floor(catalogue / 4));
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * B10, fixed in 1.0.13 - kept as a live regression test.
 *
 * On 1.0.12 the picker settled at 500+ entries and the headline claim did not hold. 1.0.13
 * traced it to "a sibling code path the 1.0.12 OpenRouter fix never covered" and capped the
 * coding-plan provider the same way the unconfigured OpenRouter state already was. The
 * measurements below are the 1.0.12 evidence, kept because they are what this test watches
 * for.
 *
 * The release notes say the Model dropdown "no longer floods you with 100+ unusable
 * entries". The direct OpenRouter path is indeed gated (test above), and for the first
 * seconds after a cold start the picker really does look the way 1.0.12 intended.
 *
 * Then the coding-plan data arrives. Sampled every 5s from a cold backend:
 *
 *     t= 0-15s   8 rows    opencode rows 0     <- the intended, tiered form
 *     t=20s     13 rows    opencode rows 0
 *     t=25s    521 rows    opencode rows 504   <- and it stays here (checked to t=120s)
 *
 * `/coding-plans` hands the opencode provider a ~500-model list, ~385 of them
 * `openrouter/...`, and because the opencode CLI is installed the renderer promotes every
 * one into Tier 1. So the fix holds only until the plan data resolves.
 *
 * This is why the test waits for the picker to settle before counting. Counting early
 * measures the good state and passes - which it did, at 6 rows and then at 18, before
 * `settle()` was made to require a stable count over several polls AND a minimum wait.
 */
test('the model picker settles at a list a user can scan', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    await openPicker(window);

    const visible = await window.locator(`${POPOVER} ${ROW}:visible`).count();
    const lines = (await window.locator(POPOVER).innerText()).split('\n');
    const viaPlan = lines.filter((l) => /openrouter\//i.test(l)).length;

    testInfo.annotations.push({
      type: 'measured',
      description: `${visible} rows once settled; ${viaPlan} of them are openrouter/* reached through a coding plan`,
    });
    await testInfo.attach('picker-on-open', { body: await window.screenshot(), contentType: 'image/png' });

    expect(
      visible,
      `the picker settles at ${visible} entries (${viaPlan} of them openrouter/* via a coding plan) - 1.0.12 set out to stop exactly this`
    ).toBeLessThan(100);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * Tier 2 is described as "greyed out with a lock icon" - i.e. visible so you know the option
 * exists, but not selectable. A collapsed section whose rows are still clickable would look
 * fixed and behave exactly like the bug.
 */
test('expanding "Needs setup" reveals entries that are shown but not selectable', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    await openPicker(window);

    const header = window.locator(TIER_HEADER).first();
    const before = await window.locator(`${POPOVER} ${ROW}:visible`).count();
    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'true', { timeout: 5_000 });
    await window.waitForTimeout(400);

    const after = await window.locator(`${POPOVER} ${ROW}:visible`).count();
    expect(after, 'expanding should reveal more rows than were visible').toBeGreaterThan(before);

    // Every newly revealed row should be locked. Checking the last one is enough to catch a
    // section that renders the lock icon but forgets to disable the control.
    const locked = window.locator(`${POPOVER} ${ROW}:visible`).last();
    const disabled = await locked.evaluate(
      (el) =>
        (el as HTMLButtonElement).disabled === true ||
        el.getAttribute('aria-disabled') === 'true' ||
        el.hasAttribute('disabled')
    );
    expect(disabled, 'a "Needs setup" entry must not be selectable').toBe(true);
    await expect(locked.locator('.model-picker-row-lock'), 'it should carry the lock marker').toHaveCount(1);

    await testInfo.attach('picker-expanded', { body: await window.screenshot(), contentType: 'image/png' });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The escape hatch the release notes promise: a one-click link from a locked entry into
 * Settings. Asserted on what it does (Settings opens) rather than on the click handler.
 */
test('the unlock link opens Settings', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    await openPicker(window);
    await window.locator(TIER_HEADER).first().click();
    await window.waitForTimeout(400);

    const link = window.locator('.model-picker-unlock-link');
    await expect(link, 'a locked tier should offer a way to fix it').toHaveCount(1);
    await link.click();

    await expect(window.locator('#settings-panel'), 'the unlock link should land in Settings').toBeVisible({
      timeout: 10_000,
    });
  } finally {
    await closeCatalaseWithin(app);
  }
});
