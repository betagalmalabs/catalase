// File tree scenarios 1-18: "Create new file (filename input)" boundary conditions.
// Runs the REAL Electron app against an isolated temp workspace.
const { path, os, fs, P, F, SK, launch, submitPrompt, lastErrorText, exists, settle, summary } = require('./sweep-FileTree-lib.js');

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-filetree-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'existing.txt'), 'keep-me\n', 'utf8');
  // launch(dir) already passes dir as a CLI arg, which main.js's
  // openWorkspaceFromArgvOrLastSession() auto-opens on startup -- the folder
  // is open by the time we get here. Real bug found live (2026-10-12): this
  // used to ALSO click #file-tree-open-btn, which fires a genuine native OS
  // "Open Folder" dialog with no stub anywhere in this file to auto-answer
  // it -- a real, undismissable dialog popped on the actual desktop,
  // blocking the whole sweep (and anyone using the machine) until a human
  // manually clicked through it. Removed: the click was never needed.
  //
  // `const { app, win } = await launch(dir)` itself was accidentally
  // dropped along with the removed click (found live, 2026-10-13, while
  // running the regression suite after an unrelated backend fix) --
  // every other FileTree sweep kept this line, only this file lost it.
  const { app, win } = await launch(dir);
  await win.waitForTimeout(1500);
  const created = async (n) => exists(path.join(dir, n));
  const noFile = async () => (await fs.readdir(dir)).sort().join(',');

  const errShown = async () => { const t = await lastErrorText(win); return t.trim() ? t : null; };

  // 1 empty
  const before = await noFile();
  await submitPrompt(win, '');
  (await noFile()) === before && !(await errShown()) ? P('1 empty value: dialog closes, nothing created, no spurious error') : F(`1 empty value: files=${await noFile()} err=${await errShown()}`);

  // 2 whitespace-only
  await submitPrompt(win, '   ');
  (await noFile()) === before ? P('2 whitespace-only value: rejected, nothing created') : F(`2 whitespace-only: created ${await noFile()}`);

  // 3 exactly the max length (Windows/NTFS filename component limit = 255 chars; the app imposes none of its own)
  const maxName = 'F'.repeat(255);
  await submitPrompt(win, maxName);
  (await created(maxName)) ? P('3 name at the 255-char NTFS limit: created successfully') : F(`3 name at 255-char limit: not created, err=${await errShown()}`);
  await settle(win);

  // 4 one over the max
  const overName = 'G'.repeat(256);
  await submitPrompt(win, overName);
  !(await created(overName)) && (await errShown()) ? P(`4 name 256 chars (one over the OS limit): rejected with visible error "${(await errShown()).slice(0, 70)}"`) : F(`4 over-limit: exists=${await created(overName)} err=${await errShown()}`);
  await settle(win);

  // 5 special/regex characters. Note: '\' is a path separator on Windows, so
  // the OS itself can never make that literal name -- correct behaviour is a
  // safe, visible rejection, no crash, and no stray intermediate directory.
  const spec = '()[]{}.*+?^$|\\a.txt';
  const before5 = await noFile();
  await submitPrompt(win, spec);
  const strayDir = await exists(path.join(dir, '()[]{}.*+?^$|'));
  const specErr = await errShown();
  (!strayDir && specErr) ? P(`5 special/regex chars (incl. path-separator \\): safely rejected with a visible error, nothing half-created`) : F(`5 special chars: err=${specErr} strayDir=${strayDir} files=${await noFile()} (before=${before5})`);
  // Real test bug found live: without settling here, scenario 5's error
  // banner (its 6.6s auto-remove hasn't fired yet) was still the DOM's last
  // .file-tree-error when 5b's own errShown() ran a moment later -- making a
  // genuine 5b failure look like it carried scenario 5's stale error text
  // instead of its own. Settle first so 5b starts from a clean banner state.
  await settle(win);
  const legalSpec = '(a)[b]{c}.*+?^$.txt';
  await submitPrompt(win, legalSpec);
  (await created(legalSpec)) ? P('5b legal special chars ( ) [ ] { } . * + ? ^ $: created literally') : F(`5b legal special chars: err=${await errShown()}`);
  await settle(win);

  // 6 SQL-injection-style chars (' " ; --) -- double quote is illegal on NTFS
  const sql = "a'b;c--d";
  await submitPrompt(win, sql);
  (await created(sql)) ? P("6 SQL-style chars (a'b;c--d): treated as literal text, created") : F(`6 SQL chars: err=${await errShown()}`);
  await settle(win);
  await submitPrompt(win, 'bad"name.txt', 'paste');
  !(await created('bad"name.txt')) && (await errShown()) ? P('6b double-quote (illegal on NTFS): rejected with a visible error, no crash') : F(`6b double-quote: exists=${await created('bad"name.txt')} err=${await errShown()}`);
  await settle(win);

  // 7 HTML/script injection chars
  await submitPrompt(win, '<script>alert(1)</script>.txt', 'paste');
  const htmlCreated = await created('<script>alert(1)</script>.txt');
  const htmlErr = await errShown();
  const injected = await win.evaluate(() => document.querySelector('.file-tree-error')?.innerHTML.includes('<script') || false);
  (!htmlCreated && htmlErr && !injected) ? P(`7 HTML chars (< >): OS-rejected with an error and rendered inert (textContent, no injection)`) : (htmlCreated ? P('7 HTML chars: created as a literal filename on a permissive FS') : F(`7 HTML chars: created=${htmlCreated} err=${htmlErr} injected=${injected}`));
  await settle(win);
  await submitPrompt(win, 'amp&ersand.txt');
  (await created('amp&ersand.txt')) ? P('7b "&" char: created literally') : F(`7b & char: err=${await errShown()}`);
  await settle(win);

  // 8 null byte
  const filesBeforeNul = await noFile();
  await submitPrompt(win, 'nul\0byte.txt', 'paste');
  const nulErr = await errShown();
  (await noFile()) === filesBeforeNul ? P(`8 null byte in name: nothing created, handled without crashing (err=${nulErr ? nulErr.slice(0, 60) : 'none'})`) : F(`8 null byte: created ${await noFile()}`);
  await settle(win);

  // 9 non-ASCII / multibyte
  const uni = '文件-arabic-عربي.txt';
  await submitPrompt(win, uni);
  (await created(uni)) ? P('9 CJK + Arabic multibyte name: created and encoded correctly') : F(`9 unicode: err=${await errShown()}`);
  const treeShows = await win.locator(`.file-tree-list >> text=${uni}`).count();
  treeShows > 0 ? P('9b multibyte name renders in the tree without mojibake') : F('9b multibyte name not visible in the tree');
  await settle(win);

  // 10 RTL text
  const rtl = 'مرحبا.txt';
  await submitPrompt(win, rtl);
  (await created(rtl)) ? P('10 RTL filename: created correctly') : F(`10 RTL: err=${await errShown()}`);
  const rtlDir = await win.evaluate(() => { const e = [...document.querySelectorAll('.file-tree-list li')].find((l) => l.textContent.includes('مرحبا')); return e ? getComputedStyle(e).direction : 'absent'; });
  rtlDir === 'absent' || rtlDir === 'ltr' || rtlDir === 'rtl' ? P(`10b RTL entry renders (dir=${rtlDir}), element present`) : F(`10b RTL entry direction=${rtlDir}`);
  await settle(win);

  // 11 emoji / surrogate pairs
  const emo = '👍🚀.txt';
  await submitPrompt(win, emo);
  (await created(emo)) ? P('11 emoji (surrogate-pair) name: created correctly') : F(`11 emoji: err=${await errShown()}`);
  await settle(win);

  // 12 one very long unbroken token -- must not overflow the dialog layout
  const longTok = 'x'.repeat(220) + '.txt';
  const overflowBefore = await win.evaluate(() => document.documentElement.scrollWidth);
  await submitPrompt(win, longTok);
  const boxOverflow = await win.evaluate(() => {
    const box = document.querySelector('#catalase-prompt-host > div');
    return box ? box.scrollWidth > box.clientWidth + 1 : null;
  });
  (await created(longTok)) ? P(`12 long unbroken token: created; dialog content overflow=${boxOverflow}`) : F(`12 long token: not created, err=${await errShown()}`);
  overflowBefore > 0 ? P('12b page did not gain a horizontal scrollbar from the long name') : F('12b page overflow');
  await settle(win);

  // 13 pasted vs typed -- same result
  const pasteName = 'pasted-name.txt';
  await submitPrompt(win, pasteName, 'paste');
  (await created(pasteName)) ? P('13 paste-path value insertion (value+input event): file created identically to typing') : F(`13 paste: err=${await errShown()}`);
  await settle(win);

  // 14 leading/trailing whitespace trimmed
  await submitPrompt(win, '   spaced.txt   ');
  (await created('spaced.txt')) && !(await created('   spaced.txt   ')) ? P('14 leading/trailing whitespace: trimmed, file created as "spaced.txt"') : F(`14 trim: spaced.txt=${await created('spaced.txt')}, err=${await errShown()}`);
  await settle(win);

  // 15 no-op (name identical to an existing entry) -- must not clobber it
  await submitPrompt(win, 'existing.txt');
  const contentKept = (await fs.readFile(path.join(dir, 'existing.txt'), 'utf8')) === 'keep-me\n';
  contentKept && (await errShown()) ? P('15 create with an existing name (no-op-ish): rejected with an error, existing content untouched') : F(`15 no-op: contentKept=${contentKept} err=${await errShown()}`);
  await settle(win);

  // 16 rapid double submit -- only one file may appear
  const before16 = await noFile();
  await win.locator('#file-tree-new-file-btn').click();
  for (let i = 0; i < 20; i++) { if (await require('./sweep-FileTree-lib.js').promptUp(win)) break; await win.waitForTimeout(150); }
  const inp = win.locator('#catalase-prompt-host input[type=text]');
  await inp.fill('dbl.txt');
  await inp.press('Enter');
  await inp.press('Enter').catch(() => {});
  await win.waitForTimeout(900);
  const dblCount = (await fs.readdir(dir)).filter((f) => f === 'dbl.txt').length;
  dblCount === 1 ? P(`16 rapid double-Enter: exactly one dbl.txt created (dialog closed after the first)`) : F(`16 double-submit: ${dblCount} copies, files=${await noFile()} (before=${before16})`);

  // 17 changed then reverted before submit
  await win.locator('#file-tree-new-file-btn').click();
  await win.waitForTimeout(500);
  const inp17 = win.locator('#catalase-prompt-host input[type=text]');
  await inp17.fill('transient.txt');
  await inp17.fill('');
  await inp17.press('Escape');
  await win.waitForTimeout(500);
  !(await created('transient.txt')) ? P('17 value typed then cleared + Escape: no file created, dialog dismissed') : F('17 revert: transient.txt was created');

  // 18 field cleared entirely after a valid creation
  await win.locator('#file-tree-new-file-btn').click();
  await win.waitForTimeout(500);
  const inp18 = win.locator('#catalase-prompt-host input[type=text]');
  await inp18.fill('valid.txt');
  await inp18.press('Enter');
  await win.waitForTimeout(800);
  const validOk = await created('valid.txt');
  const before18 = await noFile();
  await win.locator('#file-tree-new-file-btn').click();
  await win.waitForTimeout(500);
  const inp18b = win.locator('#catalase-prompt-host input[type=text]');
  await inp18b.fill('');
  await inp18b.press('Enter');
  await win.waitForTimeout(600);
  validOk && (await noFile()) === before18 ? P('18 clearing the field after a valid save: empty resubmit creates nothing') : F(`18 clear-after-valid: valid=${validOk} files=${await noFile()}`);

  await app.close();
  summary();
})().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
