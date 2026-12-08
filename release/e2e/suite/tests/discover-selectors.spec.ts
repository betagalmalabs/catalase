import { test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Utility, not a pass/fail check: dumps the real DOM + accessibility tree of the running
// app so real selectors can be mapped for the chat / workspace / source-control page
// objects (see page-objects/README.md). Run with:
//   npm test -- discover-selectors
// then inspect build/artifacts/discovery/.
test('dump DOM and accessibility tree for selector mapping', async () => {
  const { app, window } = await launchCatalase();
  try {
    const outDir = path.resolve(__dirname, '../artifacts/discovery');
    fs.mkdirSync(outDir, { recursive: true });

    const html = await window.content();
    fs.writeFileSync(path.join(outDir, 'dom.html'), html, 'utf-8');

    const ariaSnapshot = await window.locator('body').ariaSnapshot();
    fs.writeFileSync(path.join(outDir, 'aria-snapshot.yaml'), ariaSnapshot, 'utf-8');

    await window.screenshot({ path: path.join(outDir, 'screenshot.png'), fullPage: true });
  } finally {
    await closeCatalaseWithin(app);
  }
});
