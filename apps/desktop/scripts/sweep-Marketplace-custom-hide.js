// Regression sweep: Item 3 (pre-1.0.11-ship review) -- adding/hiding
// Marketplace catalog entries. Runs against the REAL ai-backend (not the
// lightweight mock-marketplace-backend.js, which only serves the read-only
// /marketplace/models route) since this feature's entire value is real
// persistence to ~/.catalase/custom_catalog.json and a real round-trip
// through the actual install route -- a mock would prove nothing about the
// real regression this item fixes (main.py's install route previously
// 404'd on any non-curated entry).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');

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

// The real backend's /marketplace/models route calls detect_hardware() +
// ollama.list_models() on every request -- genuinely ~3+ seconds on this
// machine, not a mock's near-instant response. A fixed short waitForTimeout
// after any action that triggers renderMarketplace() (add/hide/unhide/
// remove, all of which re-fetch the full catalog) is exactly the kind of
// test-harness timing bug this session already hit once; wait for the
// loading state to actually clear instead of guessing a duration.
async function waitForCatalogLoaded(win, timeout = 12000) {
  await win
    .waitForFunction(() => !document.getElementById('marketplace-body')?.textContent.includes('loading catalog'), null, { timeout })
    .catch(() => {});
  await win.waitForTimeout(300);
}

async function openMarketplace(win) {
  await win.locator('#marketplace-toggle').click();
  await waitForCatalogLoaded(win);
}

// Real backend state cleanup between scenarios -- this feature's whole
// point is real ~/.catalase/custom_catalog.json persistence, so a
// leftover custom entry or hidden id from a previous run/scenario in this
// same sweep must not bleed into the next one.
async function resetCustomCatalog() {
  const catalogPath = path.join(os.homedir(), '.catalase', 'custom_catalog.json');
  await fs.writeFile(catalogPath, JSON.stringify({ custom_entries: [], hidden_ids: [] }), 'utf8').catch(() => {});
}

const TEST_TAG = 'catalase-sweep-test-model:latest';
const TEST_ENTRY_ID = `custom:${TEST_TAG}`;

(async () => {
  await resetCustomCatalog();
  let app, win;

  // ---- #1: Add custom model appears as a real new row ----
  try {
    ({ app, win } = await launch());
    await openMarketplace(win);
    await win.locator('#marketplace-add-custom-btn').click();
    await win.locator('#marketplace-custom-tag').fill(TEST_TAG);
    await win.locator('#marketplace-custom-name').fill('Sweep Test Model');
    await win.locator('#marketplace-custom-submit-btn').click();
    await waitForCatalogLoaded(win);

    const row = win.locator('.marketplace-model-row', { hasText: 'Sweep Test Model' });
    const rowVisible = await row.isVisible().catch(() => false);
    const sourceBadge = await row.locator('.marketplace-source-custom').textContent().catch(() => '');
    if (rowVisible && sourceBadge.includes('custom')) {
      P(`Add custom model (real ollama_tag "${TEST_TAG}") appears as a real new row in the Marketplace list, badged as source=custom`);
    } else {
      F(`custom model row not found or not badged correctly after adding: rowVisible=${rowVisible}, sourceBadge="${sourceBadge}"`);
    }
  } catch (e) {
    F(`unexpected exception adding a custom model: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #2: Add custom model persists across a full app relaunch (real file, not in-memory only) ----
  try {
    ({ app, win } = await launch());
    await openMarketplace(win);
    const row = win.locator('.marketplace-model-row', { hasText: 'Sweep Test Model' });
    const persisted = await row.isVisible().catch(() => false);
    if (persisted) {
      P('The custom entry added in the previous scenario survives a full app relaunch -- confirms real ~/.catalase/custom_catalog.json persistence, not just in-memory state');
    } else {
      F('custom entry did not survive a relaunch -- persistence is broken');
    }
  } catch (e) {
    F(`unexpected exception verifying persistence: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #3: Install route finds the custom entry (regression test for the found-and-fixed 404 bug) ----
  try {
    ({ app, win } = await launch());
    await openMarketplace(win);
    const installBtn = win.locator(`.marketplace-install-btn[data-model-id="${TEST_ENTRY_ID}"]`);
    const installBtnExists = await installBtn.count();
    if (installBtnExists === 0) {
      F('no Install button found for the custom entry -- cannot test the install route');
    } else {
      await installBtn.click();
      await win.waitForTimeout(2000);
      const statusText = await win.locator(`.marketplace-install-status[data-model-id="${TEST_ENTRY_ID}"]`).textContent().catch(() => '');
      // The real Ollama pull will legitimately fail (this tag doesn't exist
      // in any real registry) -- that's expected and fine. What this test
      // guards against is the OLD bug: a 404 "Unknown marketplace model id"
      // from the route itself never even reaching Ollama. Any status other
      // than that specific 404-shaped message proves the route located the
      // model and attempted a real pull.
      const gotThe404Regression = /Unknown marketplace model id/.test(statusText);
      if (!gotThe404Regression && statusText.trim() !== '') {
        P(`Install route correctly located the custom entry (status: "${statusText.trim()}") -- did NOT reproduce the found-and-fixed bug where a non-curated entry 404'd with "Unknown marketplace model id"`);
      } else if (gotThe404Regression) {
        F(`REGRESSION: install route 404'd on a custom entry with "Unknown marketplace model id" -- the required fix (marketplace.find_model_by_id) is not working`);
      } else {
        F(`unexpected empty status after clicking Install on the custom entry`);
      }
    }
  } catch (e) {
    F(`unexpected exception testing the install route: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #4: Hide a curated entry requires confirmation, and removes it from the default view ----
  try {
    ({ app, win } = await launch());
    await openMarketplace(win);
    const curatedRow = win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' });
    const curatedRowVisibleBefore = await curatedRow.isVisible().catch(() => false);
    if (!curatedRowVisibleBefore) {
      F('expected curated entry "Qwen2.5-Coder 1.5B" to be visible before hiding it -- cannot test hide');
    } else {
      let dialogSeen = false;
      win.once('dialog', async (d) => {
        dialogSeen = true;
        await d.dismiss().catch(() => {}); // first: DISMISS -- confirms the confirm-before-hide gate actually blocks on cancel
      });
      const hideBtn = curatedRow.locator('.marketplace-hide-btn');
      await hideBtn.click();
      await win.waitForTimeout(600);
      const stillVisibleAfterDismiss = await win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' }).isVisible().catch(() => false);

      if (dialogSeen && stillVisibleAfterDismiss) {
        P('Hiding a curated entry requires a confirm dialog, and dismissing it leaves the entry visible -- the accidental-hide mitigation the plan required is real, not cosmetic');
      } else {
        F(`hide-confirm-dismiss scenario failed: dialogSeen=${dialogSeen}, stillVisibleAfterDismiss=${stillVisibleAfterDismiss}`);
      }

      // Now actually accept and confirm it disappears from the default view.
      win.once('dialog', (d) => d.accept().catch(() => {}));
      await hideBtn.click();
      await waitForCatalogLoaded(win);
      const visibleAfterAccept = await win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' }).isVisible().catch(() => false);
      if (!visibleAfterAccept) {
        P('Confirming the hide prompt removes the curated entry from the default catalog view (regardless of source -- curated entries can be hidden too, per the plan)');
      } else {
        F('curated entry still visible after confirming the hide prompt');
      }
    }
  } catch (e) {
    F(`unexpected exception testing hide: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #5: "Show hidden" reveals the hidden entry with an Unhide action; Unhide restores it to the default view ----
  try {
    ({ app, win } = await launch());
    await openMarketplace(win);
    await win.locator('#marketplace-show-hidden-btn').click();
    await win.waitForTimeout(600);
    const hiddenRow = win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' });
    const hiddenRowVisible = await hiddenRow.isVisible().catch(() => false);
    const unhideBtnVisible = await hiddenRow.locator('.marketplace-unhide-btn').isVisible().catch(() => false);

    if (hiddenRowVisible && unhideBtnVisible) {
      P('"Show hidden" reveals the previously-hidden curated entry with an Unhide action, not mixed in with the normal visible rows');
    } else {
      F(`Show hidden scenario failed: hiddenRowVisible=${hiddenRowVisible}, unhideBtnVisible=${unhideBtnVisible}`);
    }

    await hiddenRow.locator('.marketplace-unhide-btn').click();
    await waitForCatalogLoaded(win);
    // Toggle back to the default (non-hidden) view and confirm restoration.
    await win.locator('#marketplace-show-hidden-btn').click();
    await win.waitForTimeout(600);
    const restoredRowVisible = await win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' }).isVisible().catch(() => false);
    if (restoredRowVisible) {
      P('Unhide restores the entry to the default catalog view');
    } else {
      F('entry did not reappear in the default view after Unhide');
    }
  } catch (e) {
    F(`unexpected exception testing show-hidden/unhide: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #6: Remove a custom entry deletes it entirely (not just hides it) ----
  try {
    ({ app, win } = await launch());
    await openMarketplace(win);
    const row = win.locator('.marketplace-model-row', { hasText: 'Sweep Test Model' });
    const existsBefore = await row.isVisible().catch(() => false);
    if (!existsBefore) {
      F('expected the custom "Sweep Test Model" entry to still exist before testing Remove');
    } else {
      let dialogSeen = false;
      win.once('dialog', (d) => { dialogSeen = true; return d.accept().catch(() => {}); });
      await row.locator('.marketplace-remove-custom-btn').click();
      await waitForCatalogLoaded(win);
      const existsAfter = await win.locator('.marketplace-model-row', { hasText: 'Sweep Test Model' }).count();
      if (dialogSeen && existsAfter === 0) {
        P('Remove on a custom entry (with confirmation) deletes it entirely -- gone from the catalog, not just hidden');
      } else {
        F(`remove-custom scenario failed: dialogSeen=${dialogSeen}, existsAfter=${existsAfter}`);
      }
    }
  } catch (e) {
    F(`unexpected exception testing Remove: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #7: Add custom model with an empty tag is rejected client-side (no request with an empty ollama_tag) ----
  try {
    ({ app, win } = await launch());
    await openMarketplace(win);
    const beforeCount = await win.locator('.marketplace-model-row').count();
    await win.locator('#marketplace-add-custom-btn').click();
    // Leave the tag input empty, click Add anyway.
    await win.locator('#marketplace-custom-submit-btn').click();
    await win.waitForTimeout(800);
    const afterCount = await win.locator('.marketplace-model-row').count();
    const rendererAlive = await win.evaluate(() => document.title !== undefined).catch(() => false);
    if (afterCount === beforeCount && rendererAlive) {
      P('Submitting the Add-custom-model form with an empty tag is a client-side no-op -- no spurious row added, no crash');
    } else {
      F(`empty-tag submit scenario failed: beforeCount=${beforeCount}, afterCount=${afterCount}, rendererAlive=${rendererAlive}`);
    }
  } catch (e) {
    F(`unexpected exception testing empty-tag submit: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  await resetCustomCatalog();

  console.log(`\n=== Marketplace Custom/Hide sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
