import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';

// Encodes a real bug found during discovery (2026-09-03, see documents/Findings.md):
// on launch, the app logs "Failed to start a terminal: ... Could not start a shell
// (powershell.exe): File not found". This test is EXPECTED TO FAIL until that's fixed —
// it exists as a regression guard, not as evidence the feature works.
test('embedded terminal starts without error on launch', async () => {
  const { app, window } = await launchCatalase();
  try {
    const terminalError = window.getByText(/Failed to start a terminal/i);
    await expect(terminalError).not.toBeVisible({ timeout: 15_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});
