import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { installedVersion } from '../fixtures/install-paths';

/**
 * Channels, strict versioning, Help > Documentation. Originally written against 0.0.6-alpha.2
 * with that version hard-coded, which made it fail on every later build. The version the app
 * reports must now equal what was installed: CATALASE_EXPECTED_VERSION when set (CI passes the
 * package.json version), otherwise the installed Catalase.exe's ProductVersion.
 */
test('About data, release channel, Help > Documentation', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const info = await window.evaluate(() => (window as any).catalase.getAppInfo());
    console.log('APPINFO ' + JSON.stringify(info));
    const expected = process.env.CATALASE_EXPECTED_VERSION || installedVersion();
    expect(String(info.version)).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    if (expected) expect(String(info.version)).toBe(expected);

    const help = await app.evaluate(({ Menu }) => {
      const m = Menu.getApplicationMenu();
      const h = m?.items.find((i) => /help/i.test(i.label));
      return h ? h.submenu!.items.map((i) => i.label) : null;
    });
    console.log('HELPMENU ' + JSON.stringify(help));
    expect(help).toContain('Documentation');

    const opened = await app.evaluate(async ({ Menu, shell }) => {
      const calls: string[] = [];
      (shell as any).openExternal = async (u: string) => { calls.push(u); };
      const h = Menu.getApplicationMenu()!.items.find((i) => /help/i.test(i.label))!;
      const d = h.submenu!.items.find((i) => i.label === 'Documentation')!;
      d.click();
      await new Promise((r) => setTimeout(r, 500));
      return calls;
    });
    console.log('DOCURL ' + JSON.stringify(opened));
    expect(opened.join()).toContain('catalase.dev');
  } finally {
    await closeCatalaseWithin(app);
  }
});
