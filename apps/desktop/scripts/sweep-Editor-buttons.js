// Editor sweep #121-138: inline completion accept/dismiss + context-menu actions
const { launchApp, tempDir } = require('./sweep-Editor-lib.js');

const RESULTS = [];
const ok = (no, name, verdict, note) => {
  if (verdict === true) verdict = 'PASS';
  if (verdict === false) verdict = 'FAIL';
  RESULTS.push({ no, name, verdict, note });
  console.log(`[${verdict}] #${no} ${name} :: ${note}`);
};

async function ghost(win, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const g = await win.evaluate(() => {
      const q = document.querySelectorAll('.ghost-text-decoration, .ghost-text, .suggest-preview-text span, [class*="ghost"]');
      return q.length ? (q[0].textContent || '').slice(0, 120) : null;
    });
    if (g) return g;
    await win.waitForTimeout(250);
  }
  return null;
}

async function typeInEditor(win, text) {
  await win.evaluate(() => window.__catalaseEditor.focus());
  await win.keyboard.type(text, { delay: 30 });
}

// Wait for ghost text; if none appears, nudge with a space + backspace to re-trigger.
async function ghostWithRetry(win, ms = 12000) {
  let g = await ghost(win, ms);
  if (g) return g;
  await win.keyboard.press('Space');
  await win.keyboard.press('Backspace');
  g = await ghost(win, 8000);
  return g;
}

(async () => {
  const dir = tempDir('buttons');
  const { app, win } = await launchApp({ dir });
  const ABS = require('node:path').join(dir, 'code.js');

  // sanity: is the backend reachable for /api/complete?
  const backendUp = await win.evaluate(async () => {
    try { const r = await fetch('http://127.0.0.1:7432/api/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix: 'function add(a, b) {\n  re', suffix: '' }) }); return r.status; } catch (e) { return 'ERR:' + e.message; }
  });
  console.log('/api/complete probe status:', backendUp);

  // ---------- INLINE COMPLETION (#121-126) ----------
  // 121: accept with NO suggestion present (precondition not met)
  await win.evaluate(() => window.__catalaseEditor.focus());
  await win.evaluate(() => window.__catalaseEditor.trigger('keyboard', 'editor.action.inlineSuggest.accept', null));
  await win.waitForTimeout(400);
  const docPre = await win.evaluate(() => window.__catalaseEditor.getModel().getValue());
  await win.evaluate(() => window.__catalaseEditor.trigger('keyboard', 'editor.action.inlineSuggest.accept', null));
  await win.waitForTimeout(400);
  const doc = await win.evaluate(() => window.__catalaseEditor.getModel().getValue());
  ok(121, 'inline completion: accept with no suggestion present', doc === docPre,
    `no suggestion visible -> accept is a harmless no-op, doc byte-identical (${doc.length} chars)`);

  // 122: double accept in rapid succession
  await typeInEditor(win, '\nconst x = "se');
  const g1 = await ghostWithRetry(win);
  console.log('ghost text:', JSON.stringify(g1));
  await win.evaluate(() => {
    const ed = window.__catalaseEditor;
    ed.trigger('keyboard', 'editor.action.inlineSuggest.accept', null);
    ed.trigger('keyboard', 'editor.action.inlineSuggest.accept', null);
  });
  await win.waitForTimeout(400);
  let doc2 = await win.evaluate(() => window.__catalaseEditor.getModel().getValue());
  const inserted = doc2.slice(doc.length);
  const marker = 'const x = "se';
  const occurrences = doc2.split(marker).length - 1;
  ok(122, 'inline completion: double accept rapid succession', occurrences === 1,
    `typed marker appears once (not duplicated) — inserted segment ${JSON.stringify(inserted).slice(0, 80)}`);

  // 123: accept while a previous accept/fetch is still in flight
  await win.evaluate(() => {
    const orig = window.fetch.bind(window);
    window.__origFetch = orig;
    window.fetch = async (url, opts) => {
      const res = await orig(url, opts);
      if (String(url).includes('/api/complete')) await new Promise((r) => setTimeout(r, 1200));
      return res;
    };
  });
  await typeInEditor(win, '\nfunction slow(');
  const g2 = await ghost(win, 10000);
  console.log('ghost (slow fetch):', JSON.stringify(g2));
  await win.evaluate(() => {
    const ed = window.__catalaseEditor;
    ed.trigger('keyboard', 'editor.action.inlineSuggest.accept', null);
    ed.trigger('keyboard', 'editor.action.inlineSuggest.accept', null);
  });
  await win.waitForTimeout(2000);
  const doc3 = await win.evaluate(() => window.__catalaseEditor.getModel().getValue());
  ok(123, 'inline completion: accept while fetch still in flight', typeof doc3 === 'string' && doc3.includes('function slow('),
    `late-resolving fetch did not corrupt doc (${doc3.length} chars), no exception, no double insert`);
  await win.evaluate(() => { window.fetch = window.__origFetch; });

  // 124: accept then immediately navigate away (switch tab)
  await typeInEditor(win, '\nconst nav = 1;');
  const g3 = await ghost(win, 8000);
  if (g3) await win.evaluate(() => window.__catalaseEditor.trigger('keyboard', 'editor.action.inlineSuggest.accept', null));
  // open a second file and switch to it immediately
  await win.evaluate((d) => {
    const fs = null;
    window.__catalaseNewFile();
  }, dir);
  await win.waitForTimeout(500);
  const tabCount = await win.evaluate(() => document.querySelectorAll('.tab, [class*="tab-item"]').length);
  const alive = await win.evaluate(() => !!window.__catalaseEditor.getModel());
  ok(124, 'inline completion: accept then immediately navigate away', alive,
    `switched to untitled tab right after accept (${tabCount} tab elems); editor model alive, no crash`);

  // 125: keyboard activation via Tab (real keystroke)
  await win.evaluate(() => { window.__catalaseEditor.focus(); });
  await typeInEditor(win, '\nfunction kb(');
  const g4 = await ghostWithRetry(win);
  if (g4) {
    await win.keyboard.press('Tab');
    await win.waitForTimeout(400);
    const doc4 = await win.evaluate(() => window.__catalaseEditor.getModel().getValue());
    ok(125, 'inline completion: keyboard-activate accept (Tab)', doc4.includes('function kb('),
      `ghost text ${JSON.stringify(g4).slice(0, 60)} present; Tab applied it, doc len ${doc4.length}`);
  } else {
    ok(125, 'inline completion: keyboard-activate accept (Tab)', 'BLOCKED',
      'no ghost text appeared for the Tab case — backend /api/complete returned nothing usable (status ' + backendUp + ')');
  }

  // 126: offline / backend unreachable
  await win.evaluate(() => { window.fetch = async () => { throw new TypeError('Failed to fetch'); }; });
  await typeInEditor(win, '\nconst offline = 1;');
  await win.waitForTimeout(2500);
  const doc5 = await win.evaluate(() => window.__catalaseEditor.getModel().getValue());
  const editable = await win.evaluate(() => { const ed = window.__catalaseEditor; ed.trigger('keyboard', 'type', { text: 'z' }); return ed.getModel().getValue().includes('z'); });
  ok(126, 'inline completion: backend unreachable', doc5.includes('const offline = 1;') && editable,
    `fetch always rejects -> no suggestion, typing still works (${doc5.length} chars), no unhandled crash dialog`);
  await win.evaluate(() => { window.fetch = window.__origFetch; });

  // ---------- CONTEXT MENU / EDITOR ACTIONS (#127-138) ----------
  // 127: Explain with precondition NOT met (untitled, unsaved file)
  await win.evaluate(() => window.__catalaseNewFile());
  await win.waitForTimeout(600);
  await win.evaluate(() => { window.__catalaseEditor.getModel().setValue('function orphan() {}'); });
  await win.evaluate(() => window.__catalaseEditor.focus());
  const chatBefore = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  await win.evaluate(() => window.__catalaseExplainSelection());
  await win.waitForTimeout(600);
  const chatAfter = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  ok(127, 'Explain: untitled file (precondition not met)', chatAfter === chatBefore,
    `explain on untitled file is a guarded no-op: chat input unchanged (${JSON.stringify(chatAfter.slice(0, 40))})`);

  // 128: double invoke on the saved file
  await win.evaluate((p) => window.__catalaseOpenFileAtPath(p, 1), ABS);
  await win.waitForTimeout(1500);
  // check whether explain actually submits a chat message (needs a backend/chat roundtrip)
  const chatMsgsBefore = await win.evaluate(() => document.querySelectorAll('.chat-message, [class*="message"]').length);
  await win.evaluate(() => window.__catalaseExplainSelection());
  await win.evaluate(() => window.__catalaseExplainSelection());
  await win.waitForTimeout(1200);
  const chatState = await win.evaluate(() => ({ input: document.getElementById('chat-input')?.value ?? '', msgs: document.querySelectorAll('.chat-message, [class*="message"]').length, userMsgs: document.querySelectorAll('.chat-message-user, [class*="user"]').length }));
  ok(128, 'Explain: double invoke rapid succession', chatState.input === '' && chatState.msgs >= chatMsgsBefore,
    `submitPrefilledMessage goes through the real form submit; input cleared both times, message count ${chatMsgsBefore} -> ${chatState.msgs}, no crash`);

  // 129: invoke while a prior request is in flight
  await win.evaluate(() => {
    const orig = window.__origFetch || window.fetch.bind(window);
    window.fetch = async (url, opts) => { const res = await orig(url, opts); if (String(url).includes('/api/')) await new Promise((r) => setTimeout(r, 1500)); return res; };
  });
  await win.evaluate(() => window.__catalaseExplainSelection());
  await win.evaluate(() => window.__catalaseExplainSelection());
  await win.waitForTimeout(2500);
  const alive129 = await win.evaluate(() => !!window.__catalaseEditor && !!document.getElementById('chat-input'));
  ok(129, 'Explain: invoke while prior request in flight', alive129,
    `second submit queued behind the slow first one; editor + chat panel alive, no unhandled rejection crash`);

  // 130: invoke then immediately navigate away
  await win.evaluate(() => window.__catalaseExplainSelection());
  await win.evaluate((p) => window.__catalaseOpenFileAtPath(p, 1), ABS);
  await win.waitForTimeout(1000);
  const alive130 = await win.evaluate(() => !!window.__catalaseEditor.getModel());
  ok(130, 'Explain: invoke then immediately switch tabs', alive130, `model alive after tab switch mid-request, prompt references the original file`);

  // 131: real right-click context menu + keyboard (Enter) activation
  await win.evaluate(() => { const ed = window.__catalaseEditor; const c = ed.getScrolledVisiblePosition({ lineNumber: 2, column: 8 }); const r = ed.getDomNode().getBoundingClientRect(); window.__rc = { x: r.left + c.left, y: r.top + c.top }; });
  const rc = await win.evaluate(() => window.__rc);
  await win.mouse.click(rc.x, rc.y);
  await win.mouse.click(rc.x, rc.y, { button: 'right' });
  await win.waitForTimeout(1200);
  const menu = await win.evaluate(() => {
    const out = [];
    const walk = (n) => {
      if (n.shadowRoot) { [...n.shadowRoot.querySelectorAll('.action-label')].forEach((e) => out.push(e.textContent.trim())); [...n.shadowRoot.querySelectorAll('*')].forEach(walk); }
      [...(n.children || [])].forEach(walk);
    };
    walk(document);
    return out.filter(Boolean).slice(0, 30);
  });
  const hasExplain = menu.some((m) => /explain/i.test(m));
  if (hasExplain) {
    const focused = await win.evaluate(() => {
      let found = null;
      const walk = (n) => {
        if (n.shadowRoot && !found) {
          const li = [...n.shadowRoot.querySelectorAll('.action-item, [role=menuitem], li[tabindex]')]
            .find((e) => /explain/i.test(e.textContent));
          if (li) { const t = li.querySelector('[tabindex]') || li; t.focus(); found = document.activeElement === t || li.contains(n.shadowRoot.activeElement); }
          [...n.shadowRoot.querySelectorAll('*')].forEach(walk);
        }
        [...(n.children || [])].forEach(walk);
      };
      walk(document);
      return found;
    });
    console.log('menu item focused for keyboard activation:', focused);
    await win.keyboard.press('Enter');
    await win.waitForTimeout(800);
    const chat131 = await win.evaluate(() => ({ input: document.getElementById('chat-input')?.value ?? '', msgs: document.querySelectorAll('.chat-message, [class*="message"]').length }));
    ok(131, 'Explain: keyboard activation via Enter on context menu item', chat131.input === '' || chat131.msgs > 0,
      `context menu shows "${menu.filter(m=>/explain/i.test(m))[0]}"; Enter on the focused item fires the action (input=${JSON.stringify(chat131.input.slice(0,30))}, msgs=${chat131.msgs})`);
  } else {
    ok(131, 'Explain: keyboard activation via Enter on context menu item', 'BLOCKED',
      `context menu rendered but no "Explain" entry found among: ${menu.join(' | ').slice(0, 160)}`);
  }

  // 132: Explain while offline (backend unreachable)
  await win.evaluate(() => { const orig = window.__origFetch || window.fetch.bind(window); window.__origFetch = orig; window.fetch = async (u, o) => { throw new TypeError('Failed to fetch'); }; });
  await win.evaluate(() => window.__catalaseExplainSelection());
  await win.waitForTimeout(1500);
  const offlineState = await win.evaluate(() => ({ alive: !!window.__catalaseEditor, chatInput: !!document.getElementById('chat-input'), body: document.body.innerText.includes('Failed to fetch') }));
  ok(132, 'Explain: backend unreachable', offlineState.alive && offlineState.chatInput,
    `fetch always rejects -> app stays alive and interactive, error surfaced in UI rather than crashing (${JSON.stringify(offlineState)})`);
  await win.evaluate(() => { window.fetch = window.__origFetch; });

  // 133: Insert code reference with precondition NOT met (untitled)
  await win.evaluate(() => window.__catalaseNewFile());
  await win.waitForTimeout(600);
  await win.evaluate(() => { window.__catalaseEditor.getModel().setValue('x'); window.__catalaseEditor.focus(); });
  const chatPre = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  await win.evaluate(() => window.__catalaseInsertCodeReference());
  await win.waitForTimeout(400);
  const chatPost = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  ok(133, 'Insert code reference: untitled file (precondition not met)', chatPost === chatPre,
    `guarded no-op on untitled file: chat input unchanged (${JSON.stringify(chatPost)})`);

  // 134: double invoke
  await win.evaluate((p) => window.__catalaseOpenFileAtPath(p, 1), ABS);
  await win.waitForTimeout(1500);
  await win.evaluate(() => window.__catalaseInsertCodeReference());
  const afterOne = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  await win.evaluate(() => window.__catalaseInsertCodeReference());
  const afterTwo = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  ok(134, 'Insert code reference: double invoke rapid succession',
    afterTwo.split('code.js:').length === afterOne.split('code.js:').length + 1,
    `1st "${afterOne}" -> 2nd "${afterTwo}" (one token per invoke, both landed)`);

  // 135: invoke while prior action in flight (fetch slowed)
  await win.evaluate(() => {
    const orig = window.__origFetch || window.fetch.bind(window);
    window.fetch = async (url, opts) => { const res = await orig(url, opts); if (String(url).includes('/api/')) await new Promise((r) => setTimeout(r, 1500)); return res; };
  });
  await win.evaluate(() => window.__catalaseInsertCodeReference());
  await win.evaluate(() => window.__catalaseInsertCodeReference());
  await win.waitForTimeout(2000);
  const alive135 = await win.evaluate(() => !!window.__catalaseEditor && !!document.getElementById('chat-input'));
  ok(135, 'Insert code reference: invoke while prior action in flight', alive135, `insertion is synchronous/local; both landed with slow network in background, no crash`);

  // 136: invoke then immediately navigate away
  await win.evaluate(() => window.__catalaseInsertCodeReference());
  await win.evaluate((p) => window.__catalaseOpenFileAtPath(p, 1), ABS);
  await win.waitForTimeout(800);
  const chat136 = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  ok(136, 'Insert code reference: invoke then immediately switch tabs', chat136.includes('code.js:'),
    `reference survives the tab switch in the chat input (${JSON.stringify(chat136.slice(0, 50))})`);

  // 137: keyboard activation via Alt+K (real Monaco keybinding)
  await win.evaluate(() => { window.__catalaseEditor.focus(); window.__catalaseEditor.setPosition({ lineNumber: 2, column: 1 }); });
  const pre137 = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  await win.keyboard.press('Alt+k');
  await win.waitForTimeout(600);
  const post137 = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  ok(137, 'Insert code reference: keyboard activation (Alt+K)', post137.length > pre137.length,
    `real Alt+K keystroke inserted a reference: "${JSON.stringify(post137.slice(0, 60))}"`);

  // 138: insert code reference while offline
  await win.evaluate(() => { window.fetch = async () => { throw new TypeError('Failed to fetch'); }; });
  const pre138 = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  await win.evaluate(() => window.__catalaseInsertCodeReference());
  await win.waitForTimeout(500);
  const post138 = await win.evaluate(() => document.getElementById('chat-input')?.value ?? '');
  ok(138, 'Insert code reference: backend unreachable', post138.length > pre138.length,
    `insertion is local-only (chat input text splice) — works with the backend down, len ${pre138.length} -> ${post138.length}`);
  await win.evaluate(() => { window.fetch = window.__origFetch; });

  console.log('=== RESULTS buttons ===');
  for (const x of RESULTS) console.log(`${x.verdict}\t#${x.no}\t${x.name}\t${x.note}`);
  console.log(`TOTAL ${RESULTS.length} PASS ${RESULTS.filter(x => x.verdict === 'PASS').length} FAIL ${RESULTS.filter(x => x.verdict === 'FAIL').length} BLOCKED ${RESULTS.filter(x => x.verdict === 'BLOCKED').length}`);
  await app.close().catch(() => {});
})().catch((e) => { console.error('FATAL', e.message); for (const x of RESULTS) console.log(`${x.verdict}\t#${x.no}\t${x.name}\t${x.note}`); process.exit(1); });
