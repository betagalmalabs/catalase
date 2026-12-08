import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';

/**
 * 0.0.1-alpha's collapsible Settings sections.
 *
 * Release notes: "Settings sections can be collapsed and expanded; Catalase remembers
 * which ones you closed."
 * User guide: "Click any section header (API Keys, Editor, Privacy, Budget, Model routing,
 * and so on) to collapse or expand it. Catalase remembers which ones you closed."
 *
 * The implementation wraps each `.settings-header` and the siblings that follow it into a
 * `.settings-section` + `.settings-section-content` pair, toggles `content.hidden`, mirrors
 * the state onto `aria-expanded`, and persists the set of OPEN section LABELS (the
 * header's `<span>` text) as a JSON array in localStorage `catalase.settingsExpanded.v2`
 * (it stored the collapsed ones under `.v1` before 1.0.0-alpha.1, so a section added later
 * now starts closed; only "Stay updated" and "About" start open).
 *
 * One detail the guide does not mention, and which this spec pins deliberately:
 *
 *     [...r.querySelectorAll(":scope > .settings-header")].slice(1)
 *
 * `.slice(1)` drops the FIRST header, so one section is not collapsible at all. Against
 * the guide's "click any section header" that is a small overstatement. It is asserted here
 * rather than reported as a defect: excluding the top section is a defensible choice (it is
 * the panel's own title row), and the test records which section it is so that a future
 * change to the panel's order, which would silently make a different section
 * non-collapsible, shows up as a failure.
 *
 * Persistence is keyed by LABEL TEXT, so renaming a section header silently forgets its
 * collapsed state. Noted, not asserted: it is a design consequence, not a malfunction.
 */

const STORAGE_KEY = 'catalase.settingsExpanded.v2';

test.describe('collapsible Settings sections (0.0.1-alpha)', () => {
  /**
   * CLEAR THE COLLAPSED SET ON THE WAY OUT. This is not tidiness, it is a bug fix.
   *
   * The collapsed set is persisted, and the first test here collapses "the first section
   * that starts expanded" -- which on this build is **Local inference backend**. A collapsed
   * section's body sits inside `.settings-section-content[hidden]`, so it is genuinely not
   * visible, and two older specs that assert `#inference-backend-body` is visible
   * (inference-backend-1-0-26, settings-routing-inference) began failing for a reason that
   * had nothing to do with their own subject -- caused by THIS file, through localStorage,
   * across app launches.
   *
   * Clearing is the right restore target rather than snapshotting: an empty set means
   * "everything expanded", which is the default state every other spec is written against.
   *
   * Those specs have also been made robust against a genuinely collapsed section, because a
   * real user can leave one closed. Both fixes are correct: a test should not leak state,
   * and a spec should not assume a section the user can close is open.
   */
  async function clearCollapseState(window: Page): Promise<void> {
    await window.evaluate((k) => localStorage.removeItem(k), STORAGE_KEY).catch(() => {
      /* the window may already be closing */
    });
  }

  test('a section collapses on click and the collapsed set survives a restart', async ({}, testInfo) => {
    testInfo.setTimeout(240_000);

    let targetLabel = '';
    const first = await launchCatalase();
    try {
      await new OnboardingModal(first.window).dismissIfPresent();
      // Start from a known state so a leftover entry cannot make this pass vacuously.
      await first.window.evaluate((k) => localStorage.removeItem(k), STORAGE_KEY);
      await new SettingsPanel(first.window).openForTest();

      const sections = await readSections(first.window);
      console.log('--- sections, in panel order ---');
      sections.forEach((s, i) =>
        console.log(`  ${String(i).padStart(2)} ${s.label.padEnd(28)} collapsible=${s.collapsible} collapsed=${s.collapsed}`)
      );
      testInfo.annotations.push({ type: 'sections', description: JSON.stringify(sections) });

      const collapsible = sections.filter((s) => s.collapsible);
      expect(collapsible.length, 'the panel should have collapsible sections').toBeGreaterThan(2);

      const nonCollapsible = sections.filter((s) => !s.collapsible);
      expect(
        nonCollapsible.length,
        'exactly one header (the first) is excluded by the renderer\'s .slice(1); if this ' +
          'count changes, the panel order changed and a different section silently lost ' +
          'its collapse control'
      ).toBe(1);
      testInfo.annotations.push({
        type: 'not-collapsible',
        description: `the non-collapsible header is "${nonCollapsible[0]?.label}"`,
      });

      // Collapse the first collapsible section that starts expanded.
      const target = collapsible.find((s) => !s.collapsed);
      expect(target, 'at least one collapsible section should start expanded').toBeTruthy();
      targetLabel = target!.label;

      await clickHeader(first.window, targetLabel);
      await first.window.waitForTimeout(500);

      const after = (await readSections(first.window)).find((s) => s.label === targetLabel);
      expect(after?.collapsed, `clicking "${targetLabel}" should collapse it`).toBe(true);
      expect(after?.ariaExpanded, 'aria-expanded should mirror the collapsed state').toBe('false');

      const stored = await first.window.evaluate((k) => localStorage.getItem(k), STORAGE_KEY);
      testInfo.annotations.push({ type: 'stored', description: String(stored) });
      // The stored set is the sections that are OPEN, so the one just closed must be absent
      // from a set that exists (null would mean nothing was persisted at all).
      expect(stored, 'the open/closed state should be persisted').not.toBeNull();
      expect(JSON.parse(stored ?? '[]'), 'the collapsed section should no longer be in the open set').not.toContain(targetLabel);
    } finally {
      // Deliberately NOT cleared here: the relaunch below asserts the collapsed set
      // survived a restart, which is the whole point of this test. It is cleared in the
      // second launch's finally instead.
      await closeCatalaseWithin(first.app);
    }

    const second = await launchCatalase();
    try {
      await new OnboardingModal(second.window).dismissIfPresent();
      await new SettingsPanel(second.window).openForTest();
      await second.window.waitForTimeout(800);

      const restored = (await readSections(second.window)).find((s) => s.label === targetLabel);
      testInfo.annotations.push({ type: 'measured', description: `after restart "${targetLabel}" collapsed=${restored?.collapsed}` });
      expect(restored?.collapsed, `"${targetLabel}" should still be collapsed after a restart`).toBe(true);
    } finally {
      await clearCollapseState(second.window);
      await closeCatalaseWithin(second.app);
    }
  });

  test('a collapsed section can be expanded again, by click and from the keyboard', async ({}, testInfo) => {
    testInfo.setTimeout(180_000);
    const { app, window } = await launchCatalase();
    try {
      await new OnboardingModal(window).dismissIfPresent();
      await window.evaluate((k) => localStorage.removeItem(k), STORAGE_KEY);
      await new SettingsPanel(window).openForTest();

      const target = (await readSections(window)).find((s) => s.collapsible && !s.collapsed);
      expect(target, 'need an expanded collapsible section').toBeTruthy();
      const label = target!.label;

      await clickHeader(window, label);
      await window.waitForTimeout(400);
      expect((await readSections(window)).find((s) => s.label === label)?.collapsed, 'collapsed by click').toBe(true);

      await clickHeader(window, label);
      await window.waitForTimeout(400);
      expect((await readSections(window)).find((s) => s.label === label)?.collapsed, 'expanded by a second click').toBe(false);

      // The header is given role="button" and tabIndex=0, and listens for Enter and Space.
      await focusHeader(window, label);
      await window.keyboard.press('Enter');
      await window.waitForTimeout(400);
      expect(
        (await readSections(window)).find((s) => s.label === label)?.collapsed,
        'Enter on a focused header should toggle it, since it is role="button" tabindex="0"'
      ).toBe(true);

      await window.keyboard.press(' ');
      await window.waitForTimeout(400);
      expect(
        (await readSections(window)).find((s) => s.label === label)?.collapsed,
        'Space should toggle it back'
      ).toBe(false);
    } finally {
      await clearCollapseState(window);
      await closeCatalaseWithin(app);
    }
  });
});

interface SectionState {
  label: string;
  collapsible: boolean;
  collapsed: boolean;
  ariaExpanded: string | null;
}

async function readSections(window: Page): Promise<SectionState[]> {
  return window.evaluate(() => {
    const panel = document.getElementById('settings-panel');
    if (!panel) return [];
    const headers = [...panel.querySelectorAll('.settings-header')] as HTMLElement[];
    return headers.map((h) => {
      const label = h.querySelector('span')?.textContent?.trim() ?? '';
      const collapsible = h.classList.contains('settings-header-collapsible');
      const content = h.parentElement?.querySelector(':scope > .settings-section-content') as HTMLElement | null;
      return {
        label,
        collapsible,
        collapsed: collapsible ? Boolean(content?.hidden) : false,
        ariaExpanded: h.getAttribute('aria-expanded'),
      };
    });
  });
}

async function clickHeader(window: Page, label: string): Promise<void> {
  await window.evaluate((wanted) => {
    const panel = document.getElementById('settings-panel');
    const header = [...(panel?.querySelectorAll('.settings-header') ?? [])].find(
      (h) => h.querySelector('span')?.textContent?.trim() === wanted
    ) as HTMLElement | undefined;
    header?.click();
  }, label);
}

async function focusHeader(window: Page, label: string): Promise<void> {
  await window.evaluate((wanted) => {
    const panel = document.getElementById('settings-panel');
    const header = [...(panel?.querySelectorAll('.settings-header') ?? [])].find(
      (h) => h.querySelector('span')?.textContent?.trim() === wanted
    ) as HTMLElement | undefined;
    header?.focus();
  }, label);
}
