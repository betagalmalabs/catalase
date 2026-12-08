import { test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCatalase, closeCatalaseWithin, stubOpenFolderDialog } from '../fixtures/electron-app';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Utility, not a pass/fail check: same as discover-selectors.spec.ts but with the
// sample-project fixture folder actually opened, so the file-tree markup exists to read.
// Run with: npm test -- discover-selectors-with-folder
test('dump DOM with a folder open, for file-tree selector mapping', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const fixtureFolder = path.resolve(__dirname, '../fixtures/sample-project');
    await stubOpenFolderDialog(app, fixtureFolder);
    const workspace = new WorkspacePanel(window);
    await workspace.openFolder();
    await window.waitForTimeout(2000); // let the tree render

    const outDir = path.resolve(__dirname, '../artifacts/discovery-with-folder');
    fs.mkdirSync(outDir, { recursive: true });

    fs.writeFileSync(path.join(outDir, 'dom.html'), await window.content(), 'utf-8');
    fs.writeFileSync(
      path.join(outDir, 'aria-snapshot.yaml'),
      await window.locator('body').ariaSnapshot(),
      'utf-8'
    );
    await window.screenshot({ path: path.join(outDir, 'screenshot.png'), fullPage: true });
  } finally {
    await closeCatalaseWithin(app);
  }
});
