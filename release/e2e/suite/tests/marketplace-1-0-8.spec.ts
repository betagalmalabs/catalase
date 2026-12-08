import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';
import { CONNECTED_TEXT } from '../fixtures/status';

/**
 * Marketplace and llama.cpp setup — new in 1.0.8: a dynamic catalog with a Refresh button,
 * a Delete button on installed models, and a one-click "Install llama-cpp-python".
 *
 * SAFETY, WHICH SHAPES THIS WHOLE FILE. Two of the new routes do real, irreversible things
 * on the tester's machine:
 *
 *   - `DELETE /marketplace/models/installed` calls Ollama's own removal API and deletes the
 *     model from disk. This machine has models the tester pulled themselves.
 *   - `POST /system/inference-backend/install` runs a real `pip install` into whichever
 *     Python interpreter is configured.
 *
 * So nothing here confirms a deletion or starts an install. The delete path is exercised
 * only by (a) checking the button exists on installed models, (b) dismissing the
 * confirmation, which must be a no-op, and (c) asking the backend to delete a tag that does
 * not exist. The install path is checked for its controls and for how it reports a bad
 * interpreter, never for a successful install.
 */

interface Probe {
  status: number;
  body: any;
}

async function call(window: Page, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<Probe> {
  return window.evaluate(
    async ([m, p, b]) => {
      const res = await fetch(`http://127.0.0.1:7432${p}`, {
        method: m as string,
        headers: b === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: b === undefined ? undefined : JSON.stringify(b),
      });
      const text = await res.text();
      try {
        return { status: res.status, body: JSON.parse(text) };
      } catch {
        return { status: res.status, body: text };
      }
    },
    [method, path, body] as const
  );
}

/** Groups rendered rows by their display name, ignoring rows with no name. */
function groupByName<T extends { name: string }>(rows: T[]): Map<string, T[]> {
  const byName = new Map<string, T[]>();
  for (const r of rows) {
    if (!r.name) continue;
    byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
  }
  return byName;
}

test.describe('1.0.8 marketplace and llama.cpp setup', () => {
  let app: Awaited<ReturnType<typeof launchCatalase>>['app'];
  let window: Page;

  test.beforeAll(async () => {
    ({ app, window } = await launchCatalase());
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: 90_000 });
  });

  test.afterAll(async () => {
    await closeCatalaseWithin(app);
  });

  async function openMarketplace(): Promise<void> {
    await window.locator('#marketplace-toggle').click();
    await expect(window.locator('#marketplace-panel')).toBeVisible({ timeout: 15_000 });
    await expect(window.locator('.marketplace-model-row').first()).toBeVisible({ timeout: 30_000 });
  }

  test('the catalog lists models, and Refresh asks the backend for more', async ({}, testInfo) => {
    testInfo.setTimeout(240_000);
    await openMarketplace();
    try {
      const before = await window.locator('.marketplace-model-row').count();
      expect(before, 'the curated catalogue should already have entries').toBeGreaterThan(0);

      await expect(window.locator('#marketplace-refresh-btn')).toBeVisible();
      await window.locator('#marketplace-refresh-btn').click();

      // The refresh reaches out to HuggingFace, so it can legitimately fail on a machine
      // with no network. What must hold either way is that it reports back rather than
      // hanging silently, and never loses the entries already shown.
      await expect(window.locator('#marketplace-refresh-status')).not.toBeEmpty({ timeout: 90_000 });
      await testInfo.attach('after-refresh', { body: await window.screenshot(), contentType: 'image/png' });
      expect(await window.locator('.marketplace-model-row').count()).toBeGreaterThanOrEqual(before);

      // Discovered entries are labelled, so a user can tell curated from crawled.
      const badges = await window.locator('.marketplace-source-badge').count();
      await testInfo.attach('source-badges', { body: String(badges), contentType: 'text/plain' });
    } finally {
      await window.locator('#marketplace-close').click();
    }
  });

  /**
   * Catalogue dedup, against the contract as it stands rather than as it was first written.
   *
   * This test used to assert that no two rows share a display NAME, which was right for
   * 1.0.8. The contract has since changed: FEATURE_SUMMARY_1.0.12.md says the catalogue is
   * "deduplicated so two different quantizers of the same base model both stay visible
   * rather than one hiding the other". Two rows called "Qwen3.8 27B GGUF" are therefore the
   * feature working, not a regression, and the old assertion went red on 1.0.12 for saying
   * otherwise.
   *
   * What still has to hold is checked instead, in two parts:
   *   1. No catalogue ENTRY appears twice -- ids are what identify an entry, and a repeated
   *      id is a genuine merge failure.
   *   2. Rows that share a name must be tellable apart by something the user can see. Two
   *      visually identical rows would satisfy the letter of "both stay visible" while
   *      leaving the user unable to choose between them.
   */
  test('the merged catalog lists every entry once, and same-named entries are distinguishable', async ({}, testInfo) => {
    await openMarketplace();
    try {
      const rows = await window.locator('.marketplace-model-row').evaluateAll((els) =>
        els.map((el) => ({
          id:
            el.querySelector('[data-model-id]')?.getAttribute('data-model-id') ??
            el.querySelector('.marketplace-external-link')?.getAttribute('href') ??
            '',
          name: el.querySelector('.marketplace-model-name')?.textContent?.trim() ?? '',
          size: el.querySelector('.marketplace-model-size')?.textContent?.trim() ?? '',
          badge: el.querySelector('.marketplace-source-badge')?.textContent?.trim() ?? '',
        }))
      );
      expect(rows.length, 'the catalogue should have rendered rows').toBeGreaterThan(0);

      const seenIds = new Set<string>();
      const repeatedIds = rows
        .map((r) => r.id)
        .filter((id) => id && (seenIds.has(id) ? true : (seenIds.add(id), false)));
      expect(repeatedIds, `the same catalogue entry appears twice: ${repeatedIds.join(', ')}`).toEqual([]);

      const shared = [...groupByName(rows).entries()].filter(([, group]) => group.length > 1);
      testInfo.annotations.push({
        type: 'measured',
        description: `${rows.length} rows, ${new Set(rows.map((r) => r.id)).size} distinct ids; ${
          shared.length
        } name(s) shared: ${shared.map(([n, g]) => `${n} x${g.length}`).join(', ') || 'none'}`,
      });
    } finally {
      await window.locator('#marketplace-close').click();
    }
  });

  /**
   * B11, fixed in 1.0.13 - kept as a live regression test.
   *
   * Keeping both quantizers visible is the stated intent, and the entries really are
   * distinct: `Qwen3.8 27B GGUF` is four separate HuggingFace repos. On 1.0.12 all of them
   * rendered identically - same name, empty size (`size_gb` is 0.0 for discovered entries),
   * same "huggingface" source badge, same fit badge, and a link whose text is always "View
   * on HuggingFace" - so the publisher reached the screen only through a hover tooltip.
   * 1.0.13 added a publisher badge per row, and the rows now read `unsloth`,
   * `lmstudio-community`, `ggml-org`, `byteshape`.
   *
   * THE FINGERPRINT HAS TO INCLUDE THAT BADGE. It did not at first, and this test went on
   * failing after the fix shipped - asserting against the old DOM shape rather than against
   * what a user sees. A red test is a question, not a verdict.
   *
   * Asserted on visible text alone, deliberately. Including the `data-model-id` attribute
   * would make this pass while the user still saw identical rows.
   */
  test('entries sharing a name can be told apart on screen', async ({}, testInfo) => {
    await openMarketplace();
    try {
      const rows = await window.locator('.marketplace-model-row').evaluateAll((els) =>
        els.map((el) => ({
          id: el.querySelector('[data-model-id]')?.getAttribute('data-model-id') ?? '',
          name: el.querySelector('.marketplace-model-name')?.textContent?.trim() ?? '',
          size: el.querySelector('.marketplace-model-size')?.textContent?.trim() ?? '',
          badge: el.querySelector('.marketplace-source-badge')?.textContent?.trim() ?? '',
          fit: el.querySelector('[class*="marketplace-fit-badge"]')?.textContent?.trim() ?? '',
          publisher: el.querySelector('.marketplace-publisher-badge')?.textContent?.trim() ?? '',
          quant: el.querySelector('.marketplace-quant-badge')?.textContent?.trim() ?? '',
          linkText: el.querySelector('.marketplace-external-link')?.textContent?.trim() ?? '',
        }))
      );

      const shared = [...groupByName(rows).entries()].filter(([, group]) => group.length > 1);
      test.skip(shared.length === 0, 'no two catalogue entries share a name in this run');

      for (const [name, group] of shared) {
        const visible = new Set(group.map((r) => `${r.name}|${r.size}|${r.badge}|${r.fit}|${r.publisher}|${r.quant}|${r.linkText}`));
        testInfo.annotations.push({
          type: 'measured',
          description: `"${name}" x${group.length} renders as ${visible.size} distinct row(s): ${[...visible].join(' // ')}`,
        });
        expect(
          visible.size,
          `"${name}" appears ${group.length} times and every row looks the same - the ids are ${group
            .map((r) => r.id)
            .join(', ')}, but none of that reaches the screen`
        ).toBe(group.length);
      }
    } finally {
      await window.locator('#marketplace-close').click();
    }
  });

  /**
   * Delete is destructive, so this asserts the guard rails rather than the deletion:
   * dismissing the confirmation must leave the model exactly where it was.
   */
  test('Delete asks first, and dismissing it removes nothing', async ({}, testInfo) => {
    testInfo.setTimeout(240_000);
    await openMarketplace();
    try {
      const deleteButtons = window.locator('.marketplace-delete-btn');
      const count = await deleteButtons.count();
      test.skip(count === 0, 'no installed models on this machine, so Delete never renders');

      // Compare model NAMES, not a count, and require a non-empty baseline: /ollama/models
      // can transiently answer with an empty list while the daemon is busy, and an earlier
      // version of this test read 0 there and then "failed" comparing 0 against 5 -- reporting
      // a deletion that never happened.
      const installedNames = async (): Promise<string[]> =>
        ((await call(window, 'GET', '/ollama/models')).body.models ?? [])
          .map((m: any) => m.name ?? m.model)
          .filter(Boolean)
          .sort();

      const before = await installedNames();
      test.skip(before.length === 0, 'Ollama reported no installed models, so there is nothing to protect');

      // Dismiss whatever confirmation appears. If the app ever stopped asking, this rejects
      // the dialog and the check below still has to hold.
      window.once('dialog', (dialog) => dialog.dismiss().catch(() => {}));
      await deleteButtons.first().click();
      await window.waitForTimeout(2_000);

      expect(await installedNames(), 'a dismissed confirmation must not delete anything').toEqual(before);
      await testInfo.attach('after-dismissed-delete', { body: await window.screenshot(), contentType: 'image/png' });
    } finally {
      await window.locator('#marketplace-close').click();
    }
  });

  /**
   * The delete route itself, exercised with a tag that cannot exist. The tag goes in the
   * QUERY STRING, which is how the renderer calls it; sending it as a JSON body gets a 422
   * from FastAPI's validation (which is how this test first failed).
   */
  test('deleting a model that does not exist is reported, not silently accepted', async () => {
    const res = await call(
      window,
      'DELETE',
      '/marketplace/models/installed?ollama_tag=catalase-e2e-does-not-exist%3Azzz'
    );
    const text = JSON.stringify(res.body).toLowerCase();
    // Any non-2xx is an honest failure (1.0.8 answers 502 here, i.e. "Ollama refused"). A 2xx
    // is only acceptable if the body itself says it failed; silently reporting success for a
    // model that was never there is the thing this guards against.
    expect(
      res.status >= 400 || /error|not found|no such|fail/.test(text),
      `a nonexistent tag should not report plain success (status ${res.status}): ${text.slice(0, 200)}`
    ).toBe(true);
  });

  /**
   * The llama.cpp section explains itself and offers the install button. The button is NOT
   * clicked: it runs a real pip install into the tester's Python.
   */
  // Was @known-bug on 1.0.26, when the section could not render at all because
  // GET /system/inference-backend returned 500 (B13) and it showed "Could not reach the
  // backend to check inference-backend status." instead of explaining llama.cpp. 1.0.27
  // answers that route 200 again and the section renders, so the tag is dropped and this
  // goes back to being a live regression guard. See tests/inference-backend-1-0-26.spec.ts.
  test('Settings explains llama.cpp and offers a one-click install', async ({}, testInfo) => {
    testInfo.setTimeout(240_000);
    // Not the toolbar button -- see SettingsPanel.openForTest (B14, B16).
    const settings = new SettingsPanel(window);
    await settings.openForTest();
    try {
      // 0.0.1-alpha made the sections collapsible and remembers which were closed, so a
      // collapsed section genuinely hides its body -- see SettingsPanel.expandSection.
      await settings.expandSection('Local inference backend');
      const body = window.locator('#inference-backend-body');
      await expect(body).toBeVisible({ timeout: 15_000 });
      await expect(body).not.toContainText('Checking hardware', { timeout: 30_000 });
      await expect(body, 'the section should explain what llama.cpp is for').toContainText(/llama/i);
      await expect(window.locator('#llamacpp-install-btn')).toBeVisible();
      await testInfo.attach('llamacpp-section', { body: await window.screenshot(), contentType: 'image/png' });
    } finally {
      await window.locator('#settings-close').click();
    }
  });

  /**
   * The install route's failure path, driven with an interpreter that does not exist so no
   * package is ever installed anywhere.
   */
  test('installing llama-cpp-python into a nonexistent interpreter fails honestly', async ({}, testInfo) => {
    testInfo.setTimeout(240_000);
    const res = await call(window, 'POST', '/system/inference-backend/install', {
      interpreter_path: 'C:\\definitely\\not\\here\\python.exe',
    });
    await testInfo.attach('install-result', { body: JSON.stringify(res, null, 2), contentType: 'application/json' });

    expect([200, 400, 404, 500]).toContain(res.status);
    const text = JSON.stringify(res.body).toLowerCase();
    expect(text, 'the failure should say something, not come back empty').not.toBe('{}');
    expect(
      res.status !== 200 || /error|fail|not found|no file/.test(text),
      `a bogus interpreter should not report success: ${text.slice(0, 200)}`
    ).toBe(true);

    // And it must not have quietly adopted that path as the configured interpreter.
    const state = await call(window, 'GET', '/system/inference-backend');
    expect(String(state.body.external_interpreter ?? '')).not.toContain('definitely');
  });
});
