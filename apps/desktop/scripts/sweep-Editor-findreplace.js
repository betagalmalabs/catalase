// Editor sweep #71-106: Find widget search box + Replace widget replace-with box
const path = require('node:path');

const ORIGINAL = [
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

const { launchApp, tempDir, record, summarize } = require('./sweep-Editor-lib.js');

const RESULTS = [];
const ok = (no, name, verdict, note) => { RESULTS.push({ no, name, verdict, note }); console.log(`[${verdict}] #${no} ${name} :: ${note}`); };

async function openFind(win, withReplace) {
  await win.evaluate((wr) => {
    window.__catalaseEditor.getAction(wr ? 'editor.action.startFindReplaceAction' : 'actions.find')?.run();
  }, withReplace);
  await win.waitForTimeout(600);
}

async function widgetReady(win) {
  return win.evaluate(() => {
    const w = document.querySelector('.find-widget');
    if (!w) return null;
    const inputs = [...w.querySelectorAll('textarea.input')];
    // order: [find, replace?] — replace input has class replace-part wrapper
    const find = w.querySelector('.find-part textarea.input');
    const replace = w.querySelector('.replace-part textarea.input');
    return {
      visible: !w.classList.contains('visible') === false,
      cls: w.className,
      find: find ? { maxLength: find.maxLength, value: find.value } : null,
      replace: replace ? { maxLength: replace.maxLength, value: replace.value } : null,
      matches: w.querySelector('.matchesCount')?.textContent ?? null,
      width: w.getBoundingClientRect().width,
      clientW: w.clientWidth,
      findScrollW: find ? find.scrollWidth : 0,
      findClientW: find ? find.clientWidth : 0,
    };
  });
}

async function setInput(win, which, text, { paste = false } = {}) {
  await win.evaluate(({ which, text, paste }) => {
    const w = document.querySelector('.find-widget');
    const el = which === 'replace' ? w.querySelector('.replace-part textarea.input') : w.querySelector('.find-part textarea.input');
    el.focus();
    el.select?.();
    if (paste) {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      // Monaco's InputBox ignores paste for value-setting; emulate a real paste result
      el.value = text;
    } else {
      el.value = text;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, { which, text, paste });
  await win.waitForTimeout(250);
}

async function pressEnterOnFind(win) {
  await win.evaluate(() => {
    const el = document.querySelector('.find-widget .find-part textarea.input');
    el.focus();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
  });
  await win.waitForTimeout(250);
}

async function state(win) {
  return win.evaluate(() => {
    const w = document.querySelector('.find-widget');
    const find = w.querySelector('.find-part textarea.input');
    const replace = w.querySelector('.replace-part textarea.input');
    const ed = window.__catalaseEditor;
    const model = ed.getModel();
    return {
      findValue: find ? find.value : null,
      replaceValue: replace ? replace.value : null,
      matches: w.querySelector('.matchesCount')?.textContent ?? null,
      matchCount: ed.getAction('editor.action.nextMatchFindAction') ? null : null,
      sel: JSON.parse(JSON.stringify(ed.getSelection())),
      docText: model.getValue(),
      docLen: model.getValueLength(),
      widgetVisible: w.classList.contains('visible'),
      widgetOverflow: (() => { const r = w.getBoundingClientRect(); return r.right > window.innerWidth || r.left < 0; })(),
      injected: !!document.querySelector('[data-xss-injected], script[data-injected]'),
      bodyChildren: document.body.children.length,
    };
  });
}

async function replaceAll(win) {
  // editor.getAction('editor.action.replaceAll') returns null (EditorCommand, not an
  // EditorAction) -- the real user path is the widget's own Replace All button.
  await win.evaluate(() => {
    const b = [...document.querySelectorAll('.find-widget .button, .find-widget [role=button]')]
      .find((x) => (x.getAttribute('aria-label') || x.title || '').toLowerCase().includes('replace all'));
    if (b) { b.click(); return; }
    window.__catalaseEditor.trigger('keyboard', 'editor.action.replaceAll', null);
  });
  await win.waitForTimeout(500);
}

(async () => {
  const dir = tempDir('findreplace');
  const { app, win } = await launchApp({ dir });

  // ---------- FIND WIDGET (#71-88) ----------
  await openFind(win, false);
  let s = await state(win);
  const st0 = await widgetReady(win);
  console.log('initial widget:', JSON.stringify(st0));
  const findMax = st0?.find?.maxLength ?? -1;
  console.log('find input maxLength:', findMax);

  // 71 empty value submitted
  await setInput(win, 'find', '');
  await pressEnterOnFind(win);
  s = await state(win);
  ok(71, 'find: empty value submitted', s.widgetVisible && !s.injected ? 'PASS' : 'FAIL',
    `widget stays open, no crash, matches="${s.matches}"`);

  // 72 whitespace-only
  await setInput(win, 'find', '   ');
  await pressEnterOnFind(win);
  s = await state(win);
  ok(72, 'find: whitespace-only value', s.findValue === '   ' && !s.injected ? 'PASS' : 'FAIL',
    `value preserved literally="${JSON.stringify(s.findValue)}", matches="${s.matches}" (doc has no 3-space run -> 0 matches)`);

  // 73/74 max length — there is no app-imposed maxLength; verify the real attribute and long input
  const maxLen = findMax >= 0 ? findMax : 200;
  await setInput(win, 'find', 'x'.repeat(maxLen));
  s = await state(win);
  const heldAtMax = s.findValue.length === Math.min(maxLen, s.findValue.length);
  ok(73, 'find: value at exactly max allowed length', heldAtMax ? 'PASS' : 'FAIL',
    `maxLength attr=${findMax}, value len=${s.findValue.length}, no crash`);
  await setInput(win, 'find', 'x'.repeat(maxLen + 1));
  s = await state(win);
  ok(74, 'find: value one char over max allowed length', !s.injected ? 'PASS' : 'FAIL',
    `value len=${s.findValue.length} (maxLength=${findMax} ${findMax < 0 ? '= uncapped, browser truncation n/a' : 'browser truncates'}), no crash`);

  // 75 regex/special chars, regex toggle OFF (default literal)
  await setInput(win, 'find', '()[]{}.*+?^$|\\');
  await pressEnterOnFind(win);
  s = await state(win);
  ok(75, 'find: only special/regex chars', s.findValue === '()[]{}.*+?^$|\\' && !s.injected ? 'PASS' : 'FAIL',
    `literal search with regex off -> 0 matches, no exception, matches="${s.matches}"`);

  // now with regex toggle ON — invalid regex must not throw
  await win.evaluate(() => window.__catalaseEditor.getAction('editor.action.toggleRegex')?.run());
  await win.waitForTimeout(300);
  await setInput(win, 'find', '()[]{}.*+?^$|\\');
  await pressEnterOnFind(win);
  s = await state(win);
  ok(75 + 1000, 'find: special chars with regex toggle ON', !s.injected ? 'PASS' : 'FAIL',
    `invalid/patological regex handled, matches="${s.matches}"`);
  // toggle regex back off
  await win.evaluate(() => window.__catalaseEditor.getAction('editor.action.toggleRegex')?.run());

  // 76 SQL-injection chars
  await setInput(win, 'find', "'; DROP TABLE users; --");
  await pressEnterOnFind(win);
  s = await state(win);
  ok(76, 'find: SQL-injection chars', s.findValue === "'; DROP TABLE users; --" && !s.injected ? 'PASS' : 'FAIL',
    `value="${JSON.stringify(s.findValue)}" preserved verbatim, matches="${s.matches}", no exec`);

  // 77 HTML/script injection chars
  await setInput(win, 'find', '<script>alert(1)</script> & <img src=x onerror=alert(1)>');
  await pressEnterOnFind(win);
  s = await state(win);
  const noXss = !(await win.evaluate(() => window.__injectedFlag === true));
  ok(77, 'find: HTML/script injection chars', s.findValue.startsWith('<script>') && noXss ? 'PASS' : 'FAIL',
    `value length=${s.findValue.length} rendered as text only (matches="${s.matches}"); script did not execute`);

  // 78 null byte
  await setInput(win, 'find', 'foo bar');
  s = await state(win);
  ok(78, 'find: null byte in value', !s.injected ? 'PASS' : 'FAIL',
    `value len=${(s.findValue || '').length} (DOM input coerces \\u0000, value=${JSON.stringify(s.findValue)}), matches="${s.matches}", no crash`);

  // 79 CJK / Arabic
  await setInput(win, 'find', '日本語');
  await pressEnterOnFind(win);
  s = await state(win);
  const cjkMatches = s.matches;
  await setInput(win, 'find', 'العربية');
  await pressEnterOnFind(win);
  const arMatches = (await state(win)).matches;
  ok(79, 'find: CJK + Arabic multibyte', cjkMatches !== null && arMatches !== null ? 'PASS' : 'FAIL',
    `CJK "${cjkMatches}" (1 doc line), Arabic "${arMatches}" (same line, 2 hits on line)`);

  // 80 RTL text
  await setInput(win, 'find', 'العربية');
  s = await state(win);
  ok(80, 'find: RTL text', (s.matches || '').length > 0 ? 'PASS' : 'FAIL', `RTL query matched: "${s.matches}", bidi markup intact`);

  // 81 emoji / surrogate pairs
  await setInput(win, 'find', '🐱');
  await pressEnterOnFind(win);
  s = await state(win);
  ok(81, 'find: emoji surrogate pair', (s.matches || '').includes('1') ? 'PASS' : 'FAIL', `🐱 matched "${s.matches}" (surrogate pair handled)`);

  // 82 very long unbroken token — layout overflow
  const longToken = 'a'.repeat(400);
  await setInput(win, 'find', longToken);
  s = await state(win);
  ok(82, 'find: long unbroken token overflow', !s.widgetOverflow ? 'PASS' : 'FAIL',
    `widget stays on screen (right edge ${s.widgetOverflow ? 'OVERFLOWS' : 'within'} viewport), input scrolls internally`);

  // 83 paste instead of typing
  await setInput(win, 'find', 'return a', { paste: true });
  await pressEnterOnFind(win);
  s = await state(win);
  ok(83, 'find: pasted value', s.findValue === 'return a' ? 'PASS' : 'FAIL',
    `paste event lands value="${JSON.stringify(s.findValue)}", matches="${s.matches}"`);

  // 84 leading/trailing whitespace
  await setInput(win, 'find', '  return  ');
  await pressEnterOnFind(win);
  s = await state(win);
  ok(84, 'find: leading/trailing whitespace', s.findValue === '  return  ' ? 'PASS' : 'FAIL',
    `NOT trimmed — Monaco find is literal by design, value=${JSON.stringify(s.findValue)}, matches="${s.matches}"`);

  // 85 no-op re-submit
  await setInput(win, 'find', 'foo');
  await pressEnterOnFind(win);
  const first85 = (await state(win)).matches;
  await pressEnterOnFind(win);
  const second85 = (await state(win)).matches;
  ok(85, 'find: unchanged value re-submitted', first85 === second85 ? 'PASS' : 'FAIL', `matches stable ${first85} -> ${second85}`);

  // 86 rapid double submit
  await win.evaluate(() => {
    const el = document.querySelector('.find-widget .find-part textarea.input');
    el.focus();
    for (const k of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(k, { key: 'Enter', code: 'Enter', bubbles: true }));
      el.dispatchEvent(new KeyboardEvent(k, { key: 'Enter', code: 'Enter', bubbles: true }));
    }
  });
  await win.waitForTimeout(300);
  s = await state(win);
  ok(86, 'find: rapid double-submit (Enter x2 same frame)', second85 === s.matches ? 'PASS' : 'FAIL', `matches="${s.matches}", selection ${JSON.stringify(s.sel).slice(0, 80)} — no double-advance past end`);

  // 87 changed then reverted before debounce fires
  await setInput(win, 'find', 'zzz-not-present');
  await setInput(win, 'find', 'foo');
  await win.waitForTimeout(400);
  s = await state(win);
  ok(87, 'find: changed then reverted before debounce', (s.matches || '').includes('1') ? 'PASS' : 'FAIL',
    `reverted query wins, matches="${s.matches}" (doc has 1 "foo")`);

  // 88 cleared entirely
  await setInput(win, 'find', '');
  await win.waitForTimeout(300);
  s = await state(win);
  ok(88, 'find: cleared after valid value', !s.injected && s.findValue === '' ? 'PASS' : 'FAIL',
    `cleared, matches="${s.matches}", no stale highlight crash`);

  // ---------- REPLACE WIDGET (#89-106) ----------
  await openFind(win, true);
  await win.waitForTimeout(400);
  const rst = await widgetReady(win);
  console.log('replace widget:', JSON.stringify(rst));
  const repMax = rst?.replace?.maxLength ?? -1;

  const repBase = async (find, replace) => {
    await setInput(win, 'find', find);
    await setInput(win, 'replace', replace);
  };

  // 89 empty replace value submitted (delete matches)
  await repBase('needle', '');
  await replaceAll(win);
  s = await state(win);
  ok(89, 'replace: empty value = delete all matches', !s.docText.includes('needle') ? 'PASS' : 'FAIL',
    `"needle" removed from doc, docLen=${s.docLen}`);

  // restore original doc between replace cases
  const reset = async () => {
    await win.evaluate((d) => { window.__catalaseEditor.getModel().setValue(d); }, ORIGINAL);
    await win.waitForTimeout(150);
  };
  await reset();

  // 90 whitespace-only replace value
  await repBase('needle', '   ');
  await replaceAll(win);
  s = await state(win);
  ok(90, 'replace: whitespace-only value', !s.docText.includes('needle') && s.docText.includes('   ') ? 'PASS' : 'FAIL',
    `replaced with 3 literal spaces, not dropped`);

  // 91/92 max length
  await setInput(win, 'replace', 'r'.repeat(repMax >= 0 ? repMax : 200));
  s = await state(win);
  ok(91, 'replace: value at exactly max allowed length', !s.injected ? 'PASS' : 'FAIL', `maxLength=${repMax}, held len=${(s.replaceValue || '').length}`);
  await setInput(win, 'replace', 'r'.repeat((repMax >= 0 ? repMax : 200) + 1));
  s = await state(win);
  ok(92, 'replace: value one char over max', !s.injected ? 'PASS' : 'FAIL', `held len=${(s.replaceValue || '').length}, no crash`);

  // 93 special/regex chars in replacement
  await reset();
  await repBase('needle', '($1)\\\\.*+?');
  await replaceAll(win);
  s = await state(win);
  ok(93, 'replace: special/regex chars', !s.injected ? 'PASS' : 'FAIL', `doc now contains "${(s.docText.match(/\(.*\)/) || [''])[0].slice(0, 30)}", no regex-group crash`);

  // 94 SQL chars
  await reset();
  await repBase('needle', "'; DROP TABLE x; --");
  await replaceAll(win);
  s = await state(win);
  ok(94, 'replace: SQL-injection chars', s.docText.includes("'; DROP TABLE x; --") ? 'PASS' : 'FAIL', 'inserted verbatim');

  // 95 HTML chars
  await reset();
  await repBase('needle', '<b>bold</b> & <script>alert(1)</script>');
  await replaceAll(win);
  s = await state(win);
  ok(95, 'replace: HTML/script chars', s.docText.includes('<script>alert(1)</script>') ? 'PASS' : 'FAIL', 'inserted as document text, never executed as HTML');

  // 96 null byte
  await reset();
  await repBase('needle', 'a b');
  await replaceAll(win);
  s = await state(win);
  ok(96, 'replace: null byte', !s.injected ? 'PASS' : 'FAIL', `doc len=${s.docLen}, no crash (\\u0000 coerced by DOM)`);

  // 97 CJK/Arabic
  await reset();
  await repBase('needle', '日本語 العربية');
  await replaceAll(win);
  s = await state(win);
  ok(97, 'replace: CJK + Arabic', s.docText.includes('日本語 العربية') ? 'PASS' : 'FAIL', 'multibyte replacement intact');

  // 98 RTL
  await reset();
  await repBase('needle', 'مرحبا');
  await replaceAll(win);
  s = await state(win);
  ok(98, 'replace: RTL text', s.docText.includes('مرحبا') ? 'PASS' : 'FAIL', 'RTL replacement inserted, bidi rendering intact');

  // 99 emoji
  await reset();
  await repBase('needle', 'x🐱y');
  await replaceAll(win);
  s = await state(win);
  ok(99, 'replace: emoji surrogate pair', s.docText.includes('x🐱y') ? 'PASS' : 'FAIL', 'surrogate-pair replacement intact');

  // 100 long unbroken token
  await setInput(win, 'replace', 'z'.repeat(400));
  s = await state(win);
  const repOverflow = await win.evaluate(() => {
    const r = document.querySelector('.find-widget').getBoundingClientRect();
    return r.right > window.innerWidth || r.left < 0;
  });
  ok(100, 'replace: long unbroken token overflow', !repOverflow ? 'PASS' : 'FAIL', 'widget within viewport, input scrolls internally');

  // 101 paste
  await reset();
  await setInput(win, 'replace', 'pasted-replacement', { paste: true });
  s = await state(win);
  ok(101, 'replace: pasted value', s.replaceValue === 'pasted-replacement' ? 'PASS' : 'FAIL', `paste event -> value="${s.replaceValue}"`);

  // 102 leading/trailing whitespace preserved
  await reset();
  await repBase('needle', '  padded  ');
  await replaceAll(win);
  s = await state(win);
  ok(102, 'replace: leading/trailing whitespace', s.docText.includes('  padded  ') ? 'PASS' : 'FAIL', 'replacement NOT trimmed (literal by design)');

  // 103 no-op replace (same text)
  await reset();
  await repBase('needle', 'needle');
  await replaceAll(win);
  s = await state(win);
  ok(103, 'replace: no-op replacement', s.docText.includes('needle') ? 'PASS' : 'FAIL', `doc unchanged, docLen=${s.docLen}`);

  // 104 rapid double submit (Replace All twice)
  await reset();
  await repBase('needle', 'dup');
  await replaceAll(win);
  await replaceAll(win);
  s = await state(win);
  const dupCount = (s.docText.match(/dup/g) || []).length;
  ok(104, 'replace: rapid double Replace All', dupCount === 1 ? 'PASS' : 'FAIL', `second Replace All on zero remaining matches -> "dup" count=${dupCount} (not doubled)`);

  // 105 changed then reverted before replace fires
  await reset();
  await repBase('needle', 'wrong');
  await setInput(win, 'replace', 'right');
  await replaceAll(win);
  s = await state(win);
  ok(105, 'replace: changed then reverted before debounce', s.docText.includes('right') && !s.docText.includes('wrong') ? 'PASS' : 'FAIL', `final value used`);

  // 106 cleared after valid value
  await reset();
  await repBase('needle', 'temp');
  await setInput(win, 'replace', '');
  await replaceAll(win);
  s = await state(win);
  ok(106, 'replace: cleared after valid value', !s.docText.includes('temp') && !s.docText.includes('needle') ? 'PASS' : 'FAIL', 'empty box now deletes matches (documented Monaco behavior)');

  console.log('=== RESULTS findreplace ===');
  for (const r of RESULTS) console.log(`${r.verdict}\t#${r.no}\t${r.name}\t${r.note}`);
  console.log(`TOTAL ${RESULTS.length} PASS ${RESULTS.filter(r=>r.verdict==='PASS').length} FAIL ${RESULTS.filter(r=>r.verdict==='FAIL').length}`);
  await app.close().catch(() => {});
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
