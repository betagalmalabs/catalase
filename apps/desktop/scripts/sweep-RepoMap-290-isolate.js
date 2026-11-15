const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const workDir = path.join(os.tmpdir(), 'catalase-repomap-' + Date.now());
fs.mkdirSync(workDir, { recursive: true });
fs.writeFileSync(path.join(workDir, 'alpha.py'), 'def compute_sum(a, b):\n    return a + b\n');
(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: require('electron'), args: [path.join(__dirname, '..', 'main', 'main.js'), '--disable-gpu', workDir], cwd: path.join(__dirname, '..'), env });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded'); await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) await skip.click();
  await win.waitForTimeout(1000);
  for (let i = 0; i < 30; i++) {
    const r = await fetch(`http://127.0.0.1:7432/repo-map/search?root=${encodeURIComponent(workDir)}&q=compute`).then(x=>x.json()).catch(()=>null);
    if (r && r.results && r.results.length) break;
    await new Promise(r=>setTimeout(r,1000));
  }
  const present = () => win.evaluate(() => !!document.querySelector('input[placeholder="Go to Symbol in Workspace…"]'));
  const enterOnce = async (label) => {
    await win.evaluate(() => {
      window.__catalaseSymbolSearch.open();
      const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
      input.focus(); input.value = 'comp';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    console.log(label, 'after 1 Enter (items=[]) overlay present:', await present());
  };
  await enterOnce('fresh:');
  await enterOnce('second:');
  // with results present, Enter should PICK (close + open file) - expected close
  await win.evaluate(() => {
    window.__catalaseSymbolSearch.open();
    const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
    input.focus(); input.value = 'compute'; input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await win.waitForTimeout(700);
  await win.evaluate(() => {
    const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await win.waitForTimeout(600);
  console.log('with results, Enter -> overlay present (should be false=picked):', await present());
  await app.close(); process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
