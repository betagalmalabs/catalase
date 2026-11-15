// Native menu sweep — batch C: View/Go/Run menus (scenarios 213-250).
// Toggle Terminal (213-218), Next Tab (219-224), Previous Tab (225-230),
// Go to Line... value matrix (231-244), Focus Terminal (245-250).
const { setup, probe, baseline, clearToasts, healthy, verdict, summarize, clickMenu } = require('./sweep-NativeMenu-lib');
const { runGeneric } = require('./sweep-NativeMenu-generic');

const WATCHDOG = setTimeout(() => { console.error('WATCHDOG: run exceeded 3 hours, aborting'); process.exit(2); }, 10800000);

(async () => {
  const ctx = await setup('catalase-nativemenu-c');
  const { app, win } = ctx;

  const ensureTerminalHidden = async (w) => {
    let vis = await probe.terminalVisible(w);
    for (let i = 0; i < 2 && vis; i++) { await clickMenu(app, 'Toggle Terminal'); await w.waitForTimeout(500); vis = await probe.terminalVisible(w); }
    return !vis;
  };
  const ensureTwoTabs = async (w) => {
    // baseline opens a.js; make sure b.js tab exists too
    const n = await probe.tabCount(w);
    if (n < 2) { await w.locator('.file-tree-list >> text=b.js').first().click().catch(() => {}); await w.waitForTimeout(500); await w.locator('.file-tree-list >> text=a.js').first().click().catch(() => {}); await w.waitForTimeout(400); }
  };

  console.log('\n== Toggle Terminal (Ctrl+`) — 213-218 ==');
  await runGeneric(ctx, {
    nums: [213, 214, 215, 216, 217, 218], name: 'Toggle Terminal (Ctrl+`)', label: 'Toggle Terminal', accel: 'Control+`',
    pre: async (w) => { if (!(await ensureTerminalHidden(w))) throw new Error('could not close terminal to reset'); },
    fires: async (w) => (await probe.terminalVisible(w)) === true,
  });

  console.log('\n== Next Tab (Ctrl+Tab) — 219-224 ==');
  await runGeneric(ctx, {
    nums: [219, 220, 221, 222, 223, 224], name: 'Next Tab (Ctrl+Tab)', label: 'Next Tab', accel: 'Control+Tab',
    pre: ensureTwoTabs,
    badState: async (w) => { while ((await probe.tabCount(w)) > 1) { await clickMenu(app, 'Close Tab'); await w.waitForTimeout(300); } },
    fires: async (w) => !((await probe.activeTab(w)) || '').toLowerCase().includes('a.js'),
  });

  console.log('\n== Previous Tab (Ctrl+Shift+Tab) — 225-230 ==');
  await runGeneric(ctx, {
    nums: [225, 226, 227, 228, 229, 230], name: 'Previous Tab (Ctrl+Shift+Tab)', label: 'Previous Tab', accel: 'Control+Shift+Tab',
    pre: async (w) => { await ensureTwoTabs(w); await clickMenu(app, 'Next Tab'); await w.waitForTimeout(300); },
    badState: async (w) => { while ((await probe.tabCount(w)) > 1) { await clickMenu(app, 'Close Tab'); await w.waitForTimeout(300); } },
    fires: async (w) => ((await probe.activeTab(w)) || '').toLowerCase().includes('a.js'),
  });

  console.log('\n== Go to Line... (Ctrl+G) — value matrix 231-244 ==');
  const gotoCase = async (num, label, typed, expectLine /* number|null(=unchanged) */) => {
    try {
      await baseline(win);
      const before = await probe.cursorLine(win);
      const lineCount = await probe.lineCount(win);
      const r = await clickMenu(app, 'Go to Line...');
      await win.waitForTimeout(500);
      if (typed !== '') await win.keyboard.type(typed, { delay: 15 });
      await win.keyboard.press('Enter');
      await win.waitForTimeout(600);
      const after = await probe.cursorLine(win);
      const h = await healthy(win);
      const inRange = after >= 1 && after <= lineCount;
      const expected = expectLine === null ? before : expectLine;
      (r === 'CLICKED' && h && inRange && after === expected)
        ? verdict(num, `Go to Line: ${label}`, 'PASS', `typed "${typed}" -> cursor line ${after} (doc has ${lineCount} lines), quick input handled safely`)
        : verdict(num, `Go to Line: ${label}`, 'FAIL', `typed="${typed}" click=${r} before=${before} after=${after} expected=${expected} lineCount=${lineCount} healthy=${h}`);
      await win.keyboard.press('Escape').catch(() => {});
    } catch (e) { verdict(num, `Go to Line: ${label}`, 'FAIL', 'exception: ' + e.message.slice(0, 120)); }
  };
  const lc = 3; // baseline doc: 3 lines
  await gotoCase(231, 'empty value', '', 2);
  await gotoCase(232, 'zero', '0', 1);
  await gotoCase(233, 'negative number', '-5', 1);
  await gotoCase(234, 'exactly minimum (1)', '1', 1);
  await gotoCase(235, 'one below minimum (0)', '0', 1);
  await gotoCase(236, 'exactly maximum (line count)', String(lc), lc);
  await gotoCase(237, 'one above maximum', '9999', lc);
  await gotoCase(238, 'non-numeric letters', 'abc', 2);
  await gotoCase(239, 'decimal where int required', '1.5', 1);
  await gotoCase(240, 'scientific notation 1e10', '1e10', lc);
  await gotoCase(241, 'excessive leading zeros', '000000002', 2);
  await gotoCase(242, 'Infinity literally', 'Infinity', 2);
  await gotoCase(243, 'currency/thousands separators', '$1,000', 2);
  await gotoCase(244, 'beyond MAX_SAFE_INTEGER', '99999999999999999999', lc);

  console.log('\n== Focus Terminal — 245-250 ==');
  await runGeneric(ctx, {
    nums: [245, 246, 247, 248, 249, 250], name: 'Focus Terminal', label: 'Focus Terminal', accel: null,
    fires: async (w) => (await probe.terminalVisible(w)) === true,
  });

  summarize('Native menu batch C (View/Go/Run menus, 213-250)');
  await ctx.close();
  process.exit(0);
})().catch((e) => { console.error('RUNNER FAILED:', e.stack?.slice(0, 500) || e.message); process.exit(1); });
