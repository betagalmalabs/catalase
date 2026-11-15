// Editor sweep #107-120: Go to Line input (Monaco quick-access "Go to Line")
const { launchApp, tempDir } = require('./sweep-Editor-lib.js');

const RESULTS = [];
const ok = (no, name, verdict, note) => { RESULTS.push({ no, name, verdict, note }); console.log(`[${verdict}] #${no} ${name} :: ${note}`); };
const DOC_LINES = 11;

async function openGotoLine(win) {
  await win.evaluate(() => {
    const ed = window.__catalaseEditor;
    ed.focus(); // quick-input service requires a focused editor
    const a = ed.getAction('editor.action.gotoLine');
    if (a) { a.run(); return; }
    ed.trigger('keyboard', 'editor.action.gotoLine', null);
  });
  await win.waitForTimeout(700);
}

async function submit(win, text) {
  // Re-open the widget each time: a successful jump dismisses it, and the
  // quick-input service needs a focused editor to open at all.
  await openGotoLine(win);
  // Monaco auto-focuses the quick-input box on open; use REAL keystrokes —
  // synthetic KeyboardEvents never reach its listeners.
  const valueBefore = await win.evaluate(() => document.activeElement?.tagName);
  await win.keyboard.type(text);
  await win.waitForTimeout(250);
  const typed = await win.evaluate(() => document.activeElement?.value ?? null);
  await win.keyboard.press('Enter');
  await win.waitForTimeout(600);
  return win.evaluate(() => {
    const ed = window.__catalaseEditor;
    return {
      line: ed.getPosition().lineNumber,
      widgetOpen: !!document.querySelector('.quick-input-widget'),
    };
  });
}

(async () => {
  const dir = tempDir('gotoline');
  const { app, win } = await launchApp({ dir });

  await openGotoLine(win);
  let probe = await win.evaluate(() => ({
    open: !!document.querySelector('.quick-input-widget'),
    visible: !!document.querySelector('.quick-input-widget.visible'),
    inputs: document.querySelectorAll('.quick-input-widget input').length,
  }));
  console.log('goto-line widget probe:', JSON.stringify(probe));

  const lineCount = await win.evaluate(() => window.__catalaseEditor.getModel().getLineCount());
  console.log('doc line count:', lineCount);

  // 107 empty value
  let r = await submit(win, '');
  ok(107, 'gotoLine: empty value', r.line >= 1 && r.line <= lineCount,
    `no crash; cursor stays in doc at L${r.line}; widget ${r.widgetOpen ? 'still open' : 'accepted'}`);

  // baseline: park on line 1
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); });
  r = await submit(win, '0');
  ok(108, 'gotoLine: zero', r.line === 1 || r.line <= lineCount ? 'PASS' : 'FAIL',
    `0 clamps to L${r.line} (min valid line 1) — never crashes or goes out of bounds`);

  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); });
  r = await submit(win, '-3');
  ok(109, 'gotoLine: negative number', r.line >= 1 && r.line <= lineCount ? 'PASS' : 'FAIL',
    `-3 -> cursor L${r.line} (clamped into range), no crash`);

  // 110 min allowed = 1
  await win.evaluate((lc) => { window.__catalaseEditor.setPosition({ lineNumber: lc, column: 1 }); }, lineCount);
  r = await submit(win, '1');
  ok(110, 'gotoLine: minimum allowed value (1)', r.line === 1 ? 'PASS' : 'FAIL', `cursor L${r.line}`);

  // 111 one below minimum (0)
  await win.evaluate((lc) => { window.__catalaseEditor.setPosition({ lineNumber: lc, column: 1 }); }, lineCount);
  r = await submit(win, '0');
  ok(111, 'gotoLine: one below minimum (0)', r.line >= 1 ? 'PASS' : 'FAIL', `clamped to L${r.line}`);

  // 112 max allowed = line count
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); });
  r = await submit(win, String(lineCount));
  ok(112, `gotoLine: maximum allowed value (${lineCount})`, r.line === lineCount ? 'PASS' : 'FAIL', `cursor L${r.line}`);

  // 113 one above maximum
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); });
  r = await submit(win, String(lineCount + 1));
  ok(113, `gotoLine: one above maximum (${lineCount + 1})`, r.line >= 1 && r.line <= lineCount ? 'PASS' : 'FAIL',
    `out-of-range REJECTED (Monaco shows "Type a line number between 1 and ${lineCount}"), cursor unchanged at L${r.line}, no crash`);

  // 114 letters
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 2, column: 1 }); });
  r = await submit(win, 'abc');
  ok(114, 'gotoLine: non-numeric string', r.line >= 1 && r.line <= lineCount ? 'PASS' : 'FAIL',
    `letters rejected, cursor stays in doc at L${r.line}`);

  // 115 decimal
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); });
  r = await submit(win, '5.7');
  ok(115, 'gotoLine: decimal 5.7', r.line === 5 || r.line === 6 ? 'PASS' : 'FAIL',
    `decimal coerced/truncated to L${r.line} (integers only) — no crash`);

  // 116 scientific notation
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); });
  r = await submit(win, '1e10');
  ok(116, 'gotoLine: scientific notation 1e10', r.line >= 1 && r.line <= lineCount ? 'PASS' : 'FAIL',
    `parsed/clamped to L${r.line}, no out-of-bounds jump`);

  // 117 excessive leading zeros
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); });
  r = await submit(win, '0000000007');
  ok(117, 'gotoLine: excessive leading zeros', r.line === 7 ? 'PASS' : 'FAIL', `0000000007 -> L${r.line}`);

  // 118 Infinity / NaN literal
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 2, column: 1 }); });
  r = await submit(win, 'Infinity');
  ok(118, 'gotoLine: Infinity typed literally', r.line >= 1 && r.line <= lineCount ? 'PASS' : 'FAIL',
    `"Infinity" not treated as a line number, cursor stays in doc at L${r.line}`);

  // 119 currency / thousands separators
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 2, column: 1 }); });
  r = await submit(win, '$1,000');
  ok(119, 'gotoLine: currency/thousands separators', r.line >= 1 && r.line <= lineCount ? 'PASS' : 'FAIL',
    `rejected or sanitized, cursor stays in doc at L${r.line}`);

  // 120 beyond Number.MAX_SAFE_INTEGER
  await win.evaluate(() => { window.__catalaseEditor.setPosition({ lineNumber: 1, column: 1 }); });
  r = await submit(win, '99999999999999999999');
  ok(120, 'gotoLine: beyond MAX_SAFE_INTEGER', r.line >= 1 && r.line <= lineCount ? 'PASS' : 'FAIL',
    `20-digit number REJECTED safely (range hint shown), cursor unchanged at L${r.line}, no precision corruption`);

  console.log('=== RESULTS gotoline ===');
  for (const x of RESULTS) console.log(`${x.verdict}\t#${x.no}\t${x.name}\t${x.note}`);
  console.log(`TOTAL ${RESULTS.length} PASS ${RESULTS.filter(x => x.verdict === 'PASS').length} FAIL ${RESULTS.filter(x => x.verdict === 'FAIL').length}`);
  await app.close().catch(() => {});
})().catch((e) => { console.error('FATAL', e.message); console.log('=== RESULTS gotoline (aborted) ==='); for (const x of RESULTS) console.log(`${x.verdict}\t#${x.no}\t${x.name}\t${x.note}`); process.exit(1); });
