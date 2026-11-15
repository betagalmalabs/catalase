const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-vcm-diag3-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'note.md'), '# diag\n', 'utf8');

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  await app.evaluate(({ dialog }, d) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
  }, dir);
  const win = await app.firstWindow();
  await win.waitForTimeout(2000);
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(2000);

  const diag = await win.evaluate(() => {
    const el = document.getElementById('vcm-restore-banner');
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      hiddenAttr: el.hidden,
      hasHiddenAttrDOM: el.hasAttribute('hidden'),
      display: cs.display,
      visibility: cs.visibility,
      rectHeight: rect.height,
      rectWidth: rect.width,
      offsetParent: !!el.offsetParent,
    };
  });
  console.log('DIAG:', JSON.stringify(diag, null, 2));
  await app.close().catch(() => {});
  console.log('DONE');
})().catch(e => console.error('FAILED', e.stack));
