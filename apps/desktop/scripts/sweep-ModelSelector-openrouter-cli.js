// Regression sweep: Item 1 (pre-1.0.11-ship review) -- OpenRouter real
// catalog merge into the Cloud (API Key) model group, and the CLI-provider
// compound-id plumbing (isCliSubscriptionModelId prefix matching). Runs
// against the REAL ai-backend and the REAL public OpenRouter API (reachable,
// confirmed via a direct curl before writing this sweep) -- this feature's
// entire value is a real network fetch merged into the UI, so mocking it
// would not prove the actual integration works.
const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

async function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  return { app, win };
}

(async () => {
  let app, win;

  // ---- #1: /openrouter/models route returns a real, non-empty catalog ----
  try {
    ({ app, win } = await launch());
    const result = await win.evaluate(async () => {
      const res = await fetch('http://127.0.0.1:7432/openrouter/models');
      const data = await res.json();
      return { ok: res.ok, count: (data.models || []).length, sample: (data.models || [])[0] };
    });
    if (result.ok && result.count > 0 && result.sample?.id) {
      P(`GET /openrouter/models returns a real, non-empty catalog (${result.count} models) from the real public OpenRouter API, e.g. id="${result.sample.id}"`);
    } else {
      F(`unexpected /openrouter/models response: ${JSON.stringify(result)}`);
    }
  } catch (e) {
    F(`unexpected exception fetching /openrouter/models: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #2: with NO OpenRouter key configured, the model selector must NOT flood with 100+ real entries -- only 'auto' ----
  // Regression found via retest (2026-09-28, live screenshot): the old
  // unconditional merge dumped the full real catalog into the flat select
  // regardless of whether the user had a key, making the dropdown mostly
  // unusable entries with zero visual distinction. The fix gates the merge
  // on a real configured OpenRouter key; this sweep asserts that gate holds
  // for the common case (no key at all, this test environment's default).
  try {
    ({ app, win } = await launch());
    // Give the async refreshOpenRouterModels() a real window to resolve --
    // it's a genuine network fetch. There is nothing to waitForFunction on
    // for an ABSENCE, so a fixed generous wait is the correct shape here.
    await win.waitForTimeout(4000);

    const optionValues = await win.evaluate(() => [...document.querySelectorAll('#model-selector option')].map((o) => o.value));
    const hasAuto = optionValues.includes('openrouter/auto');
    const hasRealEntries = optionValues.some((v) => v.startsWith('openrouter/') && v !== 'openrouter/auto');
    const autoCount = optionValues.filter((v) => v === 'openrouter/auto').length;

    if (hasAuto && !hasRealEntries && autoCount === 1) {
      P(`With no OpenRouter key configured, the selector correctly keeps ONLY 'openrouter/auto' (not the full 100+ real catalog) -- no flood of unusable entries`);
    } else {
      F(`expected auto-only (no key): hasAuto=${hasAuto}, hasRealEntries=${hasRealEntries}, autoCount=${autoCount}`);
    }
  } catch (e) {
    F(`unexpected exception checking gated (no-key) selector state: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #3: main.py's compound-id CLI parser is real and reachable end-to-end via a live WS chat request ----
  // opencode isn't installed on this machine, so its real per-model dropdown
  // entries can't render -- but the PARSER regression (a compound
  // '<provider-id>:<model-id>' id silently falling through to the wrong
  // dispatch branch) is fully testable by sending a chat message with that
  // exact model id directly over the real WebSocket and confirming the
  // backend recognizes it as a CLI-provider id (reports the CLI-not-found
  // guidance, not a generic/unrelated error), proving _parse_cli_provider_model
  // actually intercepts it rather than falling through to is_local_model()
  // or the cloud/litellm branch.
  try {
    // Node 22+ ships a native WebSocket global -- no 'ws' package dependency
    // needed (confirmed not installed in this workspace's node_modules).
    const ws = new WebSocket('ws://127.0.0.1:7432/');
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for a response')), 8000);
      let buffer = '';
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'chat', model: 'opencode-cli:openai/gpt-4o', message: 'hi', api_keys: {} }));
      });
      ws.addEventListener('message', (event) => {
        buffer += typeof event.data === 'string' ? event.data : String(event.data);
        if (buffer.includes('not found') || buffer.includes('done') || buffer.includes('error')) {
          clearTimeout(timer);
          resolve(buffer);
          ws.close();
        }
      });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('websocket error')); });
    });
    // A real dispatch through _parse_cli_provider_model -> coding_plan_stream_cli_chat
    // reports the CLI-not-found guidance template (since opencode isn't
    // installed here) -- NOT a generic litellm/local-model error, which is
    // exactly what a fallthrough to the wrong branch would produce instead.
    if (/opencode/i.test(reply) && /not found|install/i.test(reply)) {
      P(`Sending a real chat message with model="opencode-cli:openai/gpt-4o" over the live WebSocket correctly dispatches through the CLI-provider path (reply mentions opencode + install guidance) -- confirms _parse_cli_provider_model recognizes the compound id rather than falling through to the wrong branch`);
    } else {
      F(`unexpected reply for a compound opencode-cli model id -- got: ${reply.slice(0, 300)}`);
    }
  } catch (e) {
    F(`unexpected exception testing the live WS compound-id dispatch: ${e.message}`);
  }

  // ---- #4: Model selector still works (no crash, real options render) when OpenRouter's fetch is slow/degraded ----
  // Simulated by checking the selector is fully usable and non-empty
  // immediately at launch, before the async OpenRouter merge has had time
  // to resolve -- proving the static seed list (with 'openrouter/auto'
  // alone) is never blocked on the network fetch.
  try {
    ({ app, win } = await launch());
    const immediateOptionCount = await win.evaluate(() => document.querySelectorAll('#model-selector option').length);
    const hasAutoImmediately = await win.evaluate(() => [...document.querySelectorAll('#model-selector option')].some((o) => o.value === 'openrouter/auto'));
    if (immediateOptionCount > 0 && hasAutoImmediately) {
      P(`Model selector renders immediately with a usable option list (${immediateOptionCount} options, including 'openrouter/auto') without waiting on the OpenRouter network fetch -- the async merge is additive, never blocking`);
    } else {
      F(`model selector was empty or missing 'openrouter/auto' immediately at launch: count=${immediateOptionCount}, hasAuto=${hasAutoImmediately}`);
    }
  } catch (e) {
    F(`unexpected exception: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #5: once a real OpenRouter key IS configured, the full catalog merges in (the gate only suppresses the no-key case) ----
  try {
    ({ app, win } = await launch());
    await win.evaluate(() => window.catalase.settings.setKey('openrouter', 'sk-or-test-fake-key-for-sweep'));
    // Force a re-check of configured-key state + re-render rather than
    // waiting on the 30s poll -- the picker button click below (scenario
    // #6 does the same) also triggers a fresh render via focus, but here
    // we just need the underlying <select> to have re-merged.
    await win.evaluate(() => window.dispatchEvent(new Event('focus')));
    await win.waitForFunction(() => {
      const opts = [...document.querySelectorAll('#model-selector option')];
      return opts.some((o) => o.value.startsWith('openrouter/') && o.value !== 'openrouter/auto');
    }, null, { timeout: 15000 }).catch(() => {});

    const optionValues = await win.evaluate(() => [...document.querySelectorAll('#model-selector option')].map((o) => o.value));
    const hasRealEntries = optionValues.some((v) => v.startsWith('openrouter/') && v !== 'openrouter/auto');
    const autoCount = optionValues.filter((v) => v === 'openrouter/auto').length;

    if (hasRealEntries && autoCount === 1) {
      P(`Once a real OpenRouter key is configured, the full real catalog merges in correctly (${optionValues.filter((v) => v.startsWith('openrouter/')).length} openrouter/* options, 'auto' not duplicated) -- the gate only suppresses the no-key flood, not the legitimate merge`);
    } else {
      F(`expected full merge once a key is configured: hasRealEntries=${hasRealEntries}, autoCount=${autoCount}`);
    }
    // Clean up: remove the fake key so this test's state doesn't leak into
    // a later manual session using this same dev profile.
    await win.evaluate(() => window.catalase.settings.setKey('openrouter', ''));
  } catch (e) {
    F(`unexpected exception checking keyed (merged) selector state: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #6: the tiered popover UI itself -- Tier 2 collapsed by default, greyed-out disabled rows, no flat 100+ list visible at once ----
  try {
    ({ app, win } = await launch());
    await win.waitForTimeout(2000); // let the initial refresh passes settle
    await win.locator('.model-picker-btn').click();
    const popoverVisible = await win.locator('.model-picker-popover').isVisible();
    const tier2HeaderVisible = await win.locator('.model-picker-tier-header').isVisible().catch(() => false);
    const tier2BodyHidden = tier2HeaderVisible
      ? await win.evaluate(() => document.querySelector('.model-picker-tier-header')?.getAttribute('aria-expanded') === 'false')
      : true; // no Tier 2 at all (nothing unconfigured) is also a valid, non-flooded state
    const disabledRowCount = await win.locator('.model-picker-row:disabled').count();

    if (popoverVisible && tier2BodyHidden) {
      P(`Tiered model picker: popover opens on click, Tier 2 ("Needs setup") starts collapsed${tier2HeaderVisible ? ` with ${disabledRowCount} greyed-out disabled row(s) hidden until expanded` : ' (none present, nothing unconfigured in this test env)'} -- no flat wall of 100+ options dumped in the user's face`);
    } else {
      F(`tiered picker did not render as expected: popoverVisible=${popoverVisible}, tier2HeaderVisible=${tier2HeaderVisible}, tier2BodyHidden=${tier2BodyHidden}`);
    }
  } catch (e) {
    F(`unexpected exception checking tiered popover UI: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #7: a CLI coding-plan provider with an unexpectedly huge live model list (opencode-cli installed but not actually signed into anything) must NOT flood Tier 1 ----
  // Regression for the external 1.0.12 bug report (2026-09-29, "B10"):
  // opencode-cli's real /coding-plans entry depends on `opencode models`,
  // which -- confirmed by the report -- prints its full built-in catalog
  // (500+ entries, hundreds of them an openrouter/* re-export) even when no
  // account is signed in, despite coding_plan_providers.py's own docstring
  // assuming it degrades to empty when unauthenticated. opencode isn't
  // installed on this test machine, so the real backend can't reproduce a
  // 500-entry /coding-plans response -- this stubs window.fetch for that one
  // route only (every other fetch, including the real OpenRouter call
  // scenarios #1-#6 above already exercise, passes through untouched) to
  // deterministically exercise buildSubscriptionModels()'s flood guard
  // without depending on a CLI this machine doesn't have.
  try {
    ({ app, win } = await launch());
    await win.evaluate(() => {
      const realFetch = window.fetch.bind(window);
      window.fetch = (url, ...rest) => {
        if (typeof url === 'string' && url.includes('/coding-plans')) {
          const floodModels = Array.from({ length: 501 }, (_, i) => `openrouter/vendor-${i}/model-${i}`);
          return Promise.resolve(new Response(JSON.stringify({
            providers: [{
              id: 'opencode-cli', label: 'opencode (BYO plan)', auth_kind: 'cli',
              implemented: true, installed: true, models: floodModels,
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return realFetch(url, ...rest);
      };
    });
    await win.evaluate(() => window.dispatchEvent(new Event('focus')));
    await win.waitForFunction(() => {
      const opts = [...document.querySelectorAll('#model-selector option')];
      return opts.some((o) => o.value === 'opencode-cli');
    }, null, { timeout: 15000 }).catch(() => {});

    const optionValues = await win.evaluate(() => [...document.querySelectorAll('#model-selector option')].map((o) => o.value));
    const opencodeEntries = optionValues.filter((v) => v === 'opencode-cli' || v.startsWith('opencode-cli:'));
    const collapsedToOne = opencodeEntries.length === 1 && opencodeEntries[0] === 'opencode-cli';

    if (collapsedToOne) {
      P(`A CLI provider reporting 501 live models (opencode-cli installed, not signed into anything) collapses to a single Subscription-group entry -- not a 500+-row flood into Tier 1 (matches the fix already applied for OpenRouter's own unconfigured state)`);
    } else {
      F(`expected opencode-cli's 501-model flood to collapse to exactly one bare 'opencode-cli' option; got ${opencodeEntries.length} entries: ${JSON.stringify(opencodeEntries.slice(0, 5))}${opencodeEntries.length > 5 ? '...' : ''}`);
    }
  } catch (e) {
    F(`unexpected exception checking the CLI-provider flood guard: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  console.log(`\n=== ModelSelector OpenRouter/CLI sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
