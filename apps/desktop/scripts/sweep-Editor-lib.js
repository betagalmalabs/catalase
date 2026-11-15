// Shared launch helper for the Editor area sweeps (#71-138).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const CODE = [
  'function add(a, b) {',
  '  return a + b;',
  '}',
  '',
  'function mul(a, b) {',
  '  return a * b;',
  '}',
  '',
  'const 日本語 = "中文 العربية";',
  'const emoji = "cat 🐱 dog 🐶";',
  'const needle = "foo";',
].join('\n');

async function launchApp({ dir }) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'code.js'), CODE, 'utf8');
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
  await win.waitForTimeout(2500);
  // Onboarding overlay intercepts pointer events — dismiss it first.
  const skipEarly = win.locator('#onboarding-skip');
  for (let i = 0; i < 3 && (await skipEarly.isVisible().catch(() => false)); i++) {
    await skipEarly.click().catch(() => {});
    await win.waitForTimeout(600);
  }
  // Belt-and-braces: any remaining overlay must not block the launcher.
  await win.evaluate(() => {
    const o = document.getElementById('onboarding-overlay');
    if (o) o.style.pointerEvents = 'none';
  }).catch(() => {});
  await win.locator('#file-tree-open-btn').click({ force: true });
  await win.waitForTimeout(1500);
  await win.locator('.file-tree-list >> text=code.js').first().click();
  await win.waitForTimeout(2500);
  win.on('dialog', (d) => d.dismiss().catch(() => {}));
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(400); }
  return { app, win };
}

function tempDir(tag) {
  return path.join(os.tmpdir(), `catalase-editor-${tag}-${Date.now()}`);
}

const results = [];
function record(no, name, verdict, note) {
  results.push({ no, name, verdict, note });
  console.log(`[${verdict}] #${no} ${name} :: ${note}`);
}
function summarize(tag) {
  console.log('\n=== RESULTS ' + tag + ' ===');
  for (const r of results) console.log(`${r.verdict}\t#${r.no}\t${r.name}\t${r.note}`);
  const pass = results.filter((r) => r.verdict === 'PASS').length;
  console.log(`TOTAL ${results.length} PASS ${pass} FAIL ${results.filter(r=>r.verdict==='FAIL').length} BLOCKED ${results.filter(r=>r.verdict==='BLOCKED').length}`);
}

module.exports = { launchApp, tempDir, record, summarize, CODE };
