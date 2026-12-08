import { test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCatalase, closeCatalaseWithin, stubOpenFolderDialog } from '../fixtures/electron-app';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Utility: dump DOM with a file actually opened in the Monaco editor, to find the right
// selector for rendered content (the accessible "Editor content" textbox turned out to be
// Monaco's hidden input-capture element, not the visible text — see documents/Findings.md).
test('dump DOM with a file open in the editor', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const fixtureFolder = path.resolve(__dirname, '../fixtures/sample-project');
    await stubOpenFolderDialog(app, fixtureFolder);
    const workspace = new WorkspacePanel(window);
    await workspace.openFolder();
    await workspace.fileTreeItem('README.txt').click();
    await window.waitForTimeout(2000);

    const outDir = path.resolve(__dirname, '../artifacts/discovery-file-open');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'dom.html'), await window.content(), 'utf-8');
    await window.screenshot({ path: path.join(outDir, 'screenshot.png'), fullPage: true });
  } finally {
    await closeCatalaseWithin(app);
  }
});
