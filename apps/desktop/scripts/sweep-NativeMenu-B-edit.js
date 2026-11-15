// Native menu sweep — batch B: Close Tab / Find / Replace / Select All /
// Copy Line Down / Move Line Up / Move Line Down (scenarios 171-212).
const { setup, probe, verdict, summarize } = require('./sweep-NativeMenu-lib');
const { runGeneric } = require('./sweep-NativeMenu-generic');

const value = (win) => probe.value(win);

const WATCHDOG = setTimeout(() => { console.error('WATCHDOG: run exceeded 3 hours, aborting'); process.exit(2); }, 10800000);

(async () => {
  const ctx = await setup('catalase-nativemenu-b');
  const { win } = ctx;

  const controls = [
    {
      nums: [171, 172, 173, 174, 175, 176], name: 'Close Tab (Ctrl+W)', label: 'Close Tab', accel: 'Control+W',
      badState: async (w) => { await w.evaluate(() => { const ed = window.__catalaseEditor; if (ed) ed.setValue('const a = 1;\nconst b = 2;\nconst c = 3;\n'); }); },
      fires: async (w) => (await probe.tabCount(w)) < 2,
    },
    {
      nums: [177, 178, 179, 180, 181, 182], name: 'Find (Ctrl+F)', label: 'Find', accel: 'Control+F',
      badState: async (w) => { await w.evaluate(() => { window.__catalaseEditor.setValue(''); }); await w.keyboard.press('Escape'); },
      fires: async (w) => w.evaluate(() => { const f = document.querySelector('.find-widget.visible, .editor-widget.find-widget'); return !!f && getComputedStyle(f).display !== 'none'; }),
    },
    {
      nums: [183, 184, 185, 186, 187, 188], name: 'Replace (Ctrl+H)', label: 'Replace', accel: 'Control+H',
      badState: async (w) => { await w.evaluate(() => { window.__catalaseEditor.setValue(''); }); await w.keyboard.press('Escape'); },
      fires: async (w) => w.evaluate(() => { const f = document.querySelector('.find-widget.visible, .editor-widget.find-widget'); return !!f && getComputedStyle(f).display !== 'none'; }),
    },
    {
      nums: [189, 190, 191, 192, 193, 194], name: 'Select All (Ctrl+A)', label: 'Select All', accel: 'Control+A',
      badState: async (w) => { await w.evaluate(() => { window.__catalaseEditor.setValue(''); window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); }); },
      fires: async (w) => {
        const r = await w.evaluate(() => { const ed = window.__catalaseEditor; const m = ed.getModel(); const s = ed.getSelection(); return { sel: m.getValueInRange(s), all: m.getValue() }; });
        return typeof r.sel === 'string' && r.sel === r.all && r.all.length > 0;
      },
    },
    {
      // Cursor sits on line 2 ("const b = 2;") per baseline(). A single
      // Copy Line Down duplicates that line once (2 occurrences of
      // 'const b = 2;' in the buffer); this control's #b (double-click)
      // and #c (in-flight) scenarios each issue the click TWICE with no
      // settle between, and Copy Line Down is not debounced -- confirmed
      // via isolated fresh-Electron repro (2026-09-13) that 2 real clicks
      // genuinely produce 3 occurrences, not 2. The fires() check must
      // accept either 1 or 2 duplications (>= 2 occurrences total),
      // otherwise the double-click/in-flight scenarios fail on CORRECT,
      // non-debounced app behavior (was a test-assertion bug, not a
      // product bug -- see #196/#197 in TEST_TRACKER.md).
      nums: [195, 196, 197, 198, 199, 200], name: 'Copy Line Down (Shift+Alt+Down)', label: 'Copy Line Down', accel: 'Shift+Alt+ArrowDown',
      badState: async (w) => { await w.evaluate(() => { window.__catalaseEditor.setValue(''); }); },
      fires: async (w) => (((await value(w)) || '').split('const b = 2;').length - 1) >= 2,
    },
    {
      // Cursor at line 2 ("const b = 2;"); Move Line Up swaps it with line
      // 1, bringing 'const b = 2;' to the very top of the buffer -- so
      // checking split('\n')[0] is correct here.
      nums: [201, 202, 203, 204, 205, 206], name: 'Move Line Up (Alt+Up)', label: 'Move Line Up', accel: 'Alt+ArrowUp',
      badState: async (w) => { await w.evaluate(() => window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 })); },
      fires: async (w) => ((await value(w)) || '').split('\n')[0] === 'const b = 2;',
    },
    {
      // BUG FIX (2026-09-13): this fires() check was copy-pasted from Move
      // Line Up's and never adjusted for the opposite direction. Move Line
      // Down on line 2 moves 'const b = 2;' DOWN and away from index 0, so
      // checking split('\n')[0] === 'const b = 2;' can never be true after
      // a genuine, correct Move Line Down -- confirmed via isolated
      // fresh-Electron repro: single click -> "const a=1;\nconst
      // c=3;\nconst b=2;\n...", double-click/in-flight (2 real clicks,
      // Move Line Down not debounced either) -> 'const b = 2;' pushed to
      // the last content line. The only reliable direction-agnostic signal
      // is that 'const b = 2;' is no longer at its original line index (1).
      nums: [207, 208, 209, 210, 211, 212], name: 'Move Line Down (Alt+Down)', label: 'Move Line Down', accel: 'Alt+ArrowDown',
      badState: async (w) => { await w.evaluate(() => { const ed = window.__catalaseEditor; ed.setPosition({ lineNumber: ed.getModel().getLineCount(), column: 1 }); }); },
      fires: async (w) => ((await value(w)) || '').split('\n')[1] !== 'const b = 2;',
    },
  ];

  for (const c of controls) {
    console.log(`\n== ${c.name} ==`);
    await runGeneric(ctx, c);
    await win.keyboard.press('Escape').catch(() => {});
  }

  summarize('Native menu batch B (Edit/Selection menus, 171-212)');
  await ctx.close();
  process.exit(0);
})().catch((e) => { console.error('RUNNER FAILED:', e.stack?.slice(0, 500) || e.message); process.exit(1); });
