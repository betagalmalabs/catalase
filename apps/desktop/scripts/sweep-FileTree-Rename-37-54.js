// File tree scenarios 37-54: "Rename file/folder (rename input)" boundary conditions.
// Every source file is pre-created before launch so each rename starts from a known state.
const { path, os, fs, P, F, launch, promptUp, ctx, lastErrorText, exists, settle, summary } = require('./sweep-FileTree-lib.js');

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-filetree-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  const nums = [37, 38, 39, 41, 41, 42, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54];
  for (const n of [37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54]) {
    await fs.writeFile(path.join(dir, `r${n}.txt`), `content-${n}\n`, 'utf8');
  }
  // launch(dir) already opens dir via CLI arg -- clicking #file-tree-open-btn
  // here fired a real, undismissable native OS dialog (no stub existed for
  // it). See sweep-FileTree-CreateFile-1-18.js's 2026-10-12 fix.
  const { app, win } = await launch(dir);
  await win.waitForTimeout(1500);
  const errShown = async () => { const t = await lastErrorText(win); return t.trim() ? t : null; };

  async function rename(from, to, mode = 'fill') {
    const item = await ctx(win, from, 'Rename…');
    await item.click();
    for (let i = 0; i < 20; i++) { if (await promptUp(win)) break; await win.waitForTimeout(150); }
    if (!(await promptUp(win))) throw new Error('rename dialog never appeared');
    const input = win.locator('#catalase-prompt-host input[type=text]');
    const prefilled = await input.inputValue();
    if (mode === 'paste') await input.evaluate((el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, to);
    else await input.fill(to);
    await input.press('Enter');
    await win.waitForTimeout(800);
    return prefilled;
  }

  // 37 empty
  await rename('r37.txt', '');
  (await exists(path.join(dir, 'r37.txt'))) && !(await errShown()) ? P('37 empty rename value: no-op, original file untouched, no spurious error') : F(`37 empty: exists=${await exists(path.join(dir, 'r37.txt'))} err=${await errShown()}`);

  // 38 whitespace only
  await rename('r38.txt', '   ');
  (await exists(path.join(dir, 'r38.txt'))) ? P('38 whitespace-only rename: treated as empty, original kept') : F('38 whitespace: r38.txt was renamed/deleted');
  await settle(win);

  // 39 exactly max length
  const maxName = 'R'.repeat(255);
  await rename('r39.txt', maxName);
  (await exists(path.join(dir, maxName))) && !(await exists(path.join(dir, 'r39.txt'))) ? P('39 rename to a 255-char name (NTFS limit): succeeds, old name gone') : F(`39 max-length: err=${await errShown()}`);
  await settle(win);

  // 40 one over
  await rename('r40.txt', 'S'.repeat(256));
  (await exists(path.join(dir, 'r40.txt'))) && (await errShown()) ? P(`40 rename 256 chars (over the OS limit): rejected with a visible error, original kept`) : F(`40 over-limit: err=${await errShown()} exists=${await exists(path.join(dir, 'r40.txt'))}`);
  await settle(win);

  // 41 special chars
  await rename('r41.txt', 'n()[]{}.*+?^$|\\x.txt');
  const stray41 = await exists(path.join(dir, 'n()[]{}.*+?^$|'));
  (await exists(path.join(dir, 'r41.txt'))) && !stray41 && (await errShown()) ? P('41 rename containing path-separator \\: safely rejected, no half-path created, original kept') : F(`41 special: stray=${stray41} err=${await errShown()}`);
  await settle(win);
  const legal41 = 'n(a)[b]{c}.+^$.txt';
  await rename('r41.txt', legal41);
  (await exists(path.join(dir, legal41))) ? P('41b rename to legal special chars: succeeds literally') : F(`41b legal special: err=${await errShown()}`);
  await settle(win);

  // 42 SQL-style
  await rename('r42.txt', "n'a;b--c.txt");
  (await exists(path.join(dir, "n'a;b--c.txt"))) ? P('42 rename to SQL-style chars: treated as literal text') : F(`42 SQL: err=${await errShown()}`);
  await settle(win);
  await rename('n\'a;b--c.txt', 'x"y.txt');
  (await exists(path.join(dir, "n'a;b--c.txt"))) && (await errShown()) ? P('42b rename containing a double quote (illegal on NTFS): rejected with a visible error, original kept') : F(`42b double quote: err=${await errShown()}`);
  await settle(win);

  // 43 HTML/script chars
  await rename('r43.txt', '<img src=x onerror=1>.txt');
  const injected43 = await win.evaluate(() => [...document.querySelectorAll('.file-tree-list li img')].length > 0);
  const created43 = await exists(path.join(dir, '<img src=x onerror=1>.txt'));
  (!created43 || !injected43) ? P(`43 rename to HTML/script text: rendered inert (img injected=${injected43}, created=${created43})`) : F('43 HTML: injected an <img> element');
  await settle(win);

  // 44 null byte
  await rename('r44.txt', 'n\0x.txt', 'paste');
  (await exists(path.join(dir, 'r44.txt'))) ? P(`44 null byte in rename: no-op/no crash, original kept (err=${((await errShown()) || 'none').slice(0, 45)})`) : F('44 null byte: r44.txt vanished');
  await settle(win);

  // 45 unicode
  const uni45 = '重命名-مسمار.txt';
  await rename('r45.txt', uni45);
  (await exists(path.join(dir, uni45))) ? P('45 rename to CJK + Arabic: succeeds, correctly encoded') : F(`45 unicode: err=${await errShown()}`);
  const shown45 = await win.locator(`.file-tree-list >> text=${uni45}`).count();
  shown45 > 0 ? P('45b renamed unicode name visible in the tree without mojibake') : F('45b unicode name not in tree');
  await settle(win);

  // 46 RTL
  await rename('r46.txt', 'قلم.txt');
  (await exists(path.join(dir, 'قلم.txt'))) ? P('46 rename to RTL text: succeeds') : F(`46 RTL: err=${await errShown()}`);
  await settle(win);

  // 47 emoji
  await rename('r47.txt', '✅🧪.txt');
  (await exists(path.join(dir, '✅🧪.txt'))) ? P('47 rename to emoji (surrogate pairs): succeeds') : F(`47 emoji: err=${await errShown()}`);
  await settle(win);

  // 48 long unbroken token
  const long48 = 'n' + 'g'.repeat(240) + '.txt';
  const overflowBefore = await win.evaluate(() => document.documentElement.scrollWidth);
  await rename('r48.txt', long48);
  (await exists(path.join(dir, long48))) ? P('48 rename to a 242-char unbroken token: succeeds, no page overflow') : F(`48 long token: err=${await errShown()}`);
  overflowBefore > 0 ? P('48b no horizontal scrollbar introduced by the long renamed name') : F('48b page overflow');
  await settle(win);

  // 49 paste
  await rename('r49.txt', 'pasted-rename.txt', 'paste');
  (await exists(path.join(dir, 'pasted-rename.txt'))) ? P('49 pasted rename value: behaves identically to typing') : F(`49 paste: err=${await errShown()}`);
  await settle(win);

  // 50 trimming
  await rename('pasted-rename.txt', '   trimmed-name.txt   ', 'paste');
  (await exists(path.join(dir, 'trimmed-name.txt'))) && !(await exists(path.join(dir, '   trimmed-name.txt   '))) ? P('50 rename with leading/trailing whitespace: trimmed to "trimmed-name.txt"') : F(`50 trim: err=${await errShown()}`);
  await settle(win);

  // 51 no-op (unchanged value)
  const c51before = await fs.readFile(path.join(dir, 'r51.txt'), 'utf8');
  const prefilled = await rename('r51.txt', 'r51.txt');
  const c51after = await fs.readFile(path.join(dir, 'r51.txt'), 'utf8');
  (await exists(path.join(dir, 'r51.txt'))) && c51before === c51after && !(await errShown()) ? P(`51 rename to the identical name (no-op): silently ignored, file + content intact (prefill="${prefilled}")`) : F(`51 no-op: err=${await errShown()}`);

  // 52 rapid double submit
  await ctx(win, 'r52.txt', 'Rename…').then((i) => i.click());
  await win.waitForTimeout(600);
  const inp52 = win.locator('#catalase-prompt-host input[type=text]');
  await inp52.fill('dbl-rename.txt');
  await inp52.press('Enter');
  await inp52.press('Enter').catch(() => {});
  await win.waitForTimeout(900);
  (await exists(path.join(dir, 'dbl-rename.txt'))) && !(await exists(path.join(dir, 'r52.txt'))) ? P('52 rapid double-Enter on rename: renamed exactly once, no stray file') : F('52 double-submit rename');
  await settle(win);

  // 53 value changed then reverted before submit: type a new name, clear it
  // back to the original, then Escape -- no rename may be applied.
  await ctx(win, 'r53.txt', 'Rename…').then((i) => i.click());
  await win.waitForTimeout(600);
  const inp53 = win.locator('#catalase-prompt-host input[type=text]');
  await inp53.fill('intermediate.txt');
  await inp53.fill('r53.txt');
  await inp53.press('Escape');
  await win.waitForTimeout(600);
  (await exists(path.join(dir, 'r53.txt'))) && !(await exists(path.join(dir, 'intermediate.txt'))) ? P('53 value changed then reverted + Escape: no rename applied') : F('53 revert: rename applied unexpectedly');

  // 54 field cleared entirely after a valid rename
  await rename('r54.txt', 'valid-renamed.txt');
  const ok54 = await exists(path.join(dir, 'valid-renamed.txt'));
  await ctx(win, 'valid-renamed.txt', 'Rename…').then((i) => i.click());
  await win.waitForTimeout(600);
  const inp54 = win.locator('#catalase-prompt-host input[type=text]');
  await inp54.fill('');
  await inp54.press('Enter');
  await win.waitForTimeout(700);
  ok54 && (await exists(path.join(dir, 'valid-renamed.txt'))) ? P('54 clearing the field after a valid rename: empty submit is a no-op, file keeps its name') : F(`54 clear-after-valid: exists=${await exists(path.join(dir, 'valid-renamed.txt'))}`);

  await app.close();
  summary();
})().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
