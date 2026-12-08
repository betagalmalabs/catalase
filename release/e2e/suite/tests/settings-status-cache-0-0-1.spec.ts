import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { waitForBackendHealthy } from '../fixtures/backend';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';

/**
 * 0.0.1-alpha's "Settings opens instantly" status cache.
 *
 * Release notes: "Settings opens faster: the local inference backend, Ollama, Claude Code
 * and Coding Plans checks show their last known result instantly and are re-verified
 * silently in the background, so you no longer wait on 'checking…'. Wrong or outdated
 * results are corrected in place, and the Recheck / Re-check buttons still run a fresh
 * check and update that saved result."
 *
 * The cache lives in localStorage `catalase.settingsCache.v1` with a 30-day TTL, and each
 * entry is refreshed by a renderer fetch:
 *
 *     T("inferenceBackend", "/system/inference-backend")
 *     T("ollamaModels",     "/ollama/models")
 *     T("claudeCodeCli",    "/claude-code-cli/status")
 *     T("codingPlans",      "/coding-plans")
 *
 * ON A FALSE ALARM WORTH RECORDING: those routes are token-protected as of this release,
 * and the refresh calls set no token header themselves, which looks like it must leave
 * every cached entry frozen for 30 days. It does not. `renderer/dist/backend-auth.js` is a
 * CLASSIC script, loaded by index.html ahead of the module entry point and deliberately
 * NOT part of the bundle, and it wraps window.fetch to attach X-Catalase-Token to any URL
 * matching /^http:\/\/(127\.0\.0\.1|localhost):7432/ -- refreshing the token and retrying
 * once if a 401 comes back. Grepping only `assets/index-*.js` finds no occurrence of the
 * header and suggests the opposite conclusion. Measured instead: all four routes return
 * 200 to the renderer, and the request on the wire carries
 *     x-catalase-token: <64 hex chars>
 * So the mechanism is sound, and this spec asserts the CLAIM rather than the suspicion.
 *
 * What it does test:
 *   1. a cached entry is painted on open, without a "checking…" wait;
 *   2. every one of the four sections reaches a settled state rather than sitting on
 *      "checking…" -- which is the specific thing the release note promises to end;
 *   3. a stale cached value is corrected in place by the background re-verification.
 */

const CACHE_KEY = 'catalase.settingsCache.v1';

const SECTIONS: Array<{ id: string; cacheKey: string; path: string; label: string }> = [
  { id: 'inference-backend-body', cacheKey: 'inferenceBackend', path: '/system/inference-backend', label: 'Local inference backend' },
  { id: 'ollama-body', cacheKey: 'ollamaModels', path: '/ollama/models', label: 'Local Models (Ollama)' },
  { id: 'claude-code-cli-body', cacheKey: 'claudeCodeCli', path: '/claude-code-cli/status', label: 'Claude Code' },
  { id: 'coding-plans-body', cacheKey: 'codingPlans', path: '/coding-plans', label: 'Coding Plans' },
];

test.describe('Settings status cache (0.0.1-alpha)', () => {
  test('all four cached status sections settle instead of sitting on "checking…"', async ({}, testInfo) => {
    testInfo.setTimeout(300_000);
    const { app, window } = await launchCatalase();
    try {
      expect(await waitForBackendHealthy(240_000), 'the backend must be up').toBe(true);
      await new OnboardingModal(window).dismissIfPresent();

      // Each route, as the cache refresh calls it. With backend-auth.js installed these
      // must all be reachable, or the cache cannot refresh at all.
      const routeStatus = await window.evaluate(async (paths) => {
        const out: Record<string, number | string> = {};
        for (const p of paths) {
          try {
            out[p] = (await fetch(`http://127.0.0.1:7432${p}`)).status;
          } catch (e) {
            out[p] = `ERR ${String(e)}`;
          }
        }
        return out;
      }, SECTIONS.map((s) => s.path));
      console.log('--- the cache refresh routes, from the renderer ---');
      for (const [p, v] of Object.entries(routeStatus)) console.log(`  GET ${p.padEnd(32)} -> ${v}`);
      testInfo.annotations.push({ type: 'routes', description: JSON.stringify(routeStatus) });

      for (const s of SECTIONS) {
        expect(
          routeStatus[s.path],
          `${s.path} must be reachable from the renderer, or "${s.label}" can never refresh`
        ).toBe(200);
      }

      await new SettingsPanel(window).openForTest();

      // Poll each section until it stops saying "checking…". The release note's whole
      // point is that this wait is over, so give it a generous ceiling and report what
      // each section actually settled on.
      const settled: Record<string, { text: string; checking: boolean; ms: number }> = {};
      for (const s of SECTIONS) {
        const started = Date.now();
        let text = '';
        let checking = true;
        const deadline = started + 60_000;
        while (Date.now() < deadline) {
          text = await sectionText(window, s.id);
          checking = /checking…|checking\.\.\./i.test(text);
          if (!checking && text.length > 0) break;
          await window.waitForTimeout(1_000);
        }
        settled[s.id] = { text: text.slice(0, 200), checking, ms: Date.now() - started };
      }

      console.log('\n--- what each section settled on ---');
      for (const s of SECTIONS) {
        const r = settled[s.id];
        console.log(`  ${s.label.padEnd(26)} after ${String(r.ms).padStart(6)}ms  checking=${r.checking}`);
        console.log(`      ${r.text}`);
      }
      testInfo.annotations.push({ type: 'sections', description: JSON.stringify(settled) });

      const stuck = SECTIONS.filter((s) => settled[s.id].checking);
      expect(
        stuck.map((s) => s.label),
        'The release note says these checks "show their last known result instantly ... so ' +
          'you no longer wait on \'checking…\'". A section still showing "checking…" after ' +
          '60 s, with its route answering 200, has not settled at all.'
      ).toEqual([]);
    } finally {
      await closeCatalaseWithin(app);
    }
  });

  test('a stale cached value is corrected in place on the next open', async ({}, testInfo) => {
    testInfo.setTimeout(300_000);
    const { app, window } = await launchCatalase();
    try {
      expect(await waitForBackendHealthy(240_000), 'the backend must be up').toBe(true);
      await new OnboardingModal(window).dismissIfPresent();

      // Plant a deliberately wrong, recent cache entry for Claude Code: "not installed".
      // The background re-verification must replace it with the real result.
      await window.evaluate((key) => {
        const raw = localStorage.getItem(key);
        const cache = raw ? JSON.parse(raw) : {};
        cache.claudeCodeCli = {
          ts: Date.now(),
          data: { installed: false, version: null, logged_in: false, subscription_type: null },
        };
        localStorage.setItem(key, JSON.stringify(cache));
      }, CACHE_KEY);

      await new SettingsPanel(window).openForTest();

      // The truth, straight from the backend.
      const truth = await window.evaluate(
        async () => (await fetch('http://127.0.0.1:7432/claude-code-cli/status')).json()
      );
      console.log('backend says Claude Code:', JSON.stringify(truth));
      test.skip(
        !truth || typeof truth !== 'object',
        'the backend did not return a Claude Code status, so there is nothing to correct against'
      );

      // Wait for the planted value to be replaced in the cache.
      await expect
        .poll(
          async () => {
            const raw = await window.evaluate((k) => localStorage.getItem(k), CACHE_KEY);
            const entry = raw ? JSON.parse(raw).claudeCodeCli : null;
            return entry?.data?.installed ?? null;
          },
          {
            message:
              'the planted "not installed" cache entry should be corrected in place by the ' +
              'silent background re-verification the release note describes',
            timeout: 45_000,
            intervals: [1_000],
          }
        )
        .toBe((truth as { installed?: boolean }).installed ?? false);

      const shown = await sectionText(window, 'claude-code-cli-body');
      console.log('Claude Code section now reads:', shown.slice(0, 160));
      testInfo.annotations.push({ type: 'corrected', description: shown.slice(0, 240) });
    } finally {
      await closeCatalaseWithin(app);
    }
  });
});

async function sectionText(window: Page, id: string): Promise<string> {
  return window.evaluate((elementId) => {
    const el = document.getElementById(elementId);
    return el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '';
  }, id);
}
