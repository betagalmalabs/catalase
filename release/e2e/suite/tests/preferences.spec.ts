import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';

/**
 * Settings / preferences — substantially new in 0.0.4 (main/preferencesStore.js).
 *
 * 0.0.1's Settings panel only held API-key fields plus a few editor preferences with no
 * confirmed persistence story (documents/Findings.md checked it purely to look for a VCM
 * snapshot control). 0.0.4 backs it with a real JSON file in userData
 * (`catalase-preferences.json`), split into editor / privacy / budget / aiBehaviour
 * sections, shallow-merged over defaults so an older file missing a newer key still
 * loads.
 *
 * The valuable assertion here is not "the widget changed" but "the change survived a
 * restart", which is the part that actually breaks.
 */

async function preferencesFile(window: import('@playwright/test').Page): Promise<string> {
  const logPath: string = await window.evaluate(() =>
    (window as unknown as { catalase: any }).catalase.errorLog.path()
  );
  // Both files live in the same userData dir; errorLog.path() is the only one exposed.
  return path.join(path.dirname(logPath), 'catalase-preferences.json');
}

function readPrefs(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
}

// Two full app launches, so this needs more than the config's 60s default — a launch that
// has to spawn its own backend takes ~20s on its own (see tests/lifecycle.spec.ts).
test('an editor preference change is written to disk and survives a restart', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  let prefsFile = '';
  let original: number | null = null;

  const first = await launchCatalase();
  try {
    await new OnboardingModal(first.window).dismissIfPresent();
    const settings = new SettingsPanel(first.window);
    await settings.open();
    // 0.0.1-alpha made the Settings sections collapsible and remembers which were closed,
    // so a collapsed Editor section genuinely hides these inputs -- see
    // SettingsPanel.expandSection.
    await settings.expandSection('Editor');

    prefsFile = await preferencesFile(first.window);
    original = Number(await settings.tabSizeInput.inputValue());
    const changed = original === 8 ? 4 : 8;

    await settings.tabSizeInput.fill(String(changed));
    // The store writes on change, so make sure the change event actually fires.
    await settings.tabSizeInput.blur();

    await expect
      .poll(() => (fs.existsSync(prefsFile) ? readPrefs(prefsFile).editor?.tabSize : null), {
        message: 'changing tab size should persist to catalase-preferences.json',
        timeout: 15_000,
      })
      .toBe(changed);

    await closeCatalaseWithin(first.app);

    // Relaunch and confirm the UI reflects the stored value, not the default.
    const second = await launchCatalase();
    try {
      await new OnboardingModal(second.window).dismissIfPresent();
      const settings2 = new SettingsPanel(second.window);
      await settings2.open();
      await settings2.expandSection('Editor');
      await expect(settings2.tabSizeInput).toHaveValue(String(changed));
    } finally {
      await closeCatalaseWithin(second.app);
    }
  } finally {
    // Restore whatever the machine had before, so this test leaves no trace.
    if (prefsFile && original !== null && fs.existsSync(prefsFile)) {
      const prefs = readPrefs(prefsFile);
      prefs.editor.tabSize = original;
      fs.writeFileSync(prefsFile, JSON.stringify(prefs, null, 2), 'utf-8');
    }
  }
});

test('the preferences file exposes the documented section shape', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();

    // Read through the app's own IPC rather than the file, so this also covers the
    // defaults path on a machine that has never written the file.
    const prefs = await window.evaluate(() =>
      (window as unknown as { catalase: any }).catalase.preferences.getAll()
    );

    // 'workspace' is new in 1.0.0 (lastOpenedRoot, the folder reopened on launch); 'ui' is new
    // in 1.0.8 and holds panelOrder, moved here out of localStorage because localStorage was
    // not durable enough across a fast quit (bug B8).
    //
    // 'history' appeared between 1.0.22 and 1.0.26 and holds `retentionDays` (default 90):
    // a conversation nobody has touched in that many days is auto-ARCHIVED — not deleted —
    // the next time its store is opened, across both the per-project stores and 1.0.23's new
    // folder-independent one. It is exposed in Settings as `#pref-history-retention`, so the
    // policy is visible and changeable rather than hidden, and `/remember` records are
    // explicitly out of scope for it.
    //
    // 'updates' is new in 0.0.1-alpha and holds `autoCheck` (default true), which gates the
    // auto-updater's 30-second-after-launch and 6-hourly checks. main/updater.js reads it at
    // FIRE time rather than caching it, so toggling it needs no restart, and it is exposed in
    // Settings > About as `#pref-auto-update`.
    //
    // This assertion is an exact-match on purpose, and it has now earned that twice. It
    // failed on 1.0.26 for `history` and on 0.0.1-alpha for `updates`, rather than quietly
    // ignoring a new key: a default that governs what the app does on its own -- retaining
    // data, or reaching out to the network -- should not be able to appear in a build without
    // a test noticing.
    //
    // The difference between the two is worth recording. `history`/`retentionDays` arrived
    // undocumented: none of the three documents delivered with 1.0.26 mentioned it. `updates`
    // /`autoCheck` is documented in both the release notes ("Turn automatic checks off in
    // Settings > About") and the user guide, and the control really is there. So this failure
    // is the guard working as intended on a change that was properly disclosed.
    expect(Object.keys(prefs).sort()).toEqual([
      'aiBehaviour',
      'budget',
      'editor',
      'history',
      'privacy',
      'ui',
      'updates',
      'workspace',
    ]);
    expect(typeof prefs.editor.theme).toBe('string');
    expect(typeof prefs.editor.fontSize).toBe('number');
    expect(typeof prefs.editor.tabSize).toBe('number');
    expect(typeof prefs.editor.inlineCompletion).toBe('boolean');
    expect(typeof prefs.privacy.localOnlyMode).toBe('boolean');
    expect(typeof prefs.budget.defaultCapUsd).toBe('number');
    expect(typeof prefs.aiBehaviour.defaultModel).toBe('string');
    expect(typeof prefs.updates.autoCheck).toBe('boolean');
    // Every launch in this suite clears it first (fixtures/preferences.ts), so null here.
    expect(prefs.workspace.lastOpenedRoot).toBeNull();
    // panelOrder is null by default and an array once the user has reordered panels.
    expect(prefs.ui.panelOrder === null || Array.isArray(prefs.ui.panelOrder)).toBe(true);
    // retentionDays: a number of days, or null meaning "keep forever, skip pruning".
    expect(
      prefs.history.retentionDays === null || typeof prefs.history.retentionDays === 'number'
    ).toBe(true);
    if (typeof prefs.history.retentionDays === 'number') {
      expect(prefs.history.retentionDays).toBeGreaterThan(0);
    }
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('setSection rejects an unknown section instead of silently writing it', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();

    const result = await window.evaluate(() =>
      (window as unknown as { catalase: any }).catalase.preferences.setSection('not-a-section', {
        x: 1,
      })
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('PREFERENCES_ERROR');

    // And the bad section must not have leaked into the stored preferences.
    const prefs = await window.evaluate(() =>
      (window as unknown as { catalase: any }).catalase.preferences.getAll()
    );
    expect(prefs).not.toHaveProperty('not-a-section');
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('stored API keys are never returned in plaintext to the key-listing channel', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();

    // settings:listKeys is what the Settings UI renders from. Whatever it returns must be
    // masked — the raw value has its own separate channel (getKeyForRequest) that the UI
    // never calls for display.
    const keys = await window.evaluate(() =>
      (window as unknown as { catalase: any }).catalase.settings.listKeys()
    );

    expect(Object.keys(keys).sort()).toEqual([
      'anthropic',
      'google',
      'openai',
      'openrouter',
      'zhipu',
      // 1.0.0: the GLM Coding Plan key has its own slot. It used to share 'zhipu', so saving
      // either key could silently break the other.
      'zhipu_coding_plan',
    ]);
    for (const [provider, entry] of Object.entries<any>(keys)) {
      expect(typeof entry.configured, `${provider}.configured`).toBe('boolean');
      if (entry.configured) {
        expect(entry.masked, `${provider} must be masked`).toMatch(/•/);
      } else {
        expect(entry.masked, `${provider} has no key so masked should be null`).toBeNull();
      }
    }
  } finally {
    await closeCatalaseWithin(app);
  }
});
