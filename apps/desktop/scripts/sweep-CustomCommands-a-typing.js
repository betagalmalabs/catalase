// Sweep: "Custom commands" scenarios 310-345.
// 310-327 = typing a custom /command-name; 328-345 = $ARGUMENTS substitution.
// Every assertion is against real app behaviour: the message actually handed
// to the WebSocket (expansion ground truth) and the rendered bubble (XSS).
const path = require('node:path');
const fs = require('node:fs/promises');
const { makeWorkspace, launch, submit, drain, doubleSubmit, typeThenEnter, cleanup } = require('./sweep-CustomCommands-lib');

const R = {};
const P = (n, why) => { R[n] = 'PASS: ' + why; console.log(`  PASS  #${n} ${why}`); };
const F = (n, why) => { R[n] = 'FAIL: ' + why; console.log(`  FAIL  #${n} ${why}`); };
const D = (n, o) => console.log(`        #${n} detail: ${JSON.stringify(o).slice(0, 260)}`);

const NL = String.fromCharCode(10);
const TPL = (a) => ["# Echo command", "Say exactly ECHO[" + a + "]END"].join(NL);
const TPL2 = TPL;
const LONG = 'a'.repeat(60); // real file name boundary we control

(async () => {
  const { dir, cmdDir } = await makeWorkspace('typing');
  await fs.writeFile(path.join(cmdDir, 'echo.md'), '# Echo command\nSay exactly ECHO[$ARGUMENTS]END', 'utf8');
  await fs.writeFile(path.join(cmdDir, `${LONG}.md`), '# Long\nLONGCMD[$ARGUMENTS]', 'utf8');
  await fs.writeFile(path.join(cmdDir, 'plain.md'), 'Static template, no placeholder', 'utf8');

  const { app, win } = await launch(dir);
  const input = win.locator('#chat-input');

  const loaded = await win.evaluate(async (root) => {
    const r = await fetch(`http://127.0.0.1:7432/commands?root=${encodeURIComponent(root)}`);
    return (await r.json()).commands.map((c) => c.name);
  }, dir);
  console.log('  backend command list:', JSON.stringify(loaded).slice(0, 120));
  if (!loaded.includes('echo')) F(0, 'SETUP BROKEN: echo.md not listed by backend');

  // ---- 310-327: typing a custom /command-name ----
  let s = await submit(win, '');
  (!s.newSends.length && !s.bubbles) ? P(310, 'empty submit sends nothing, renders no bubble, no crash')
    : F(310, `empty submit produced ${s.newSends.length} send(s), ${s.bubbles} bubble(s)`);

  s = await submit(win, '   \t\n   ');
  (!s.newSends.length && !s.bubbles) ? P(311, 'whitespace-only value is trimmed to nothing and sends nothing')
    : F(311, `whitespace-only value sent: ${JSON.stringify(s.newSends)}`);

  s = await submit(win, `/${LONG} hello`);
  (s.newSends.length === 1 && s.newSends[0] === '# Long\nLONGCMD[hello]')
    ? P(312, '60-char (existing file) command name resolves and expands to its real template')
    : F(312, `boundary-length name did not expand correctly: ${JSON.stringify(s.newSends)}`);
  D(312, { bubble: s.lastBubble.slice(0, 80) });

  s = await submit(win, `/${LONG}a hello`);
  (s.newSends.length === 1 && s.newSends[0] === `/${LONG}a hello`)
    ? P(313, 'name one char over the longest real file name falls through as literal text, no crash')
    : F(313, `over-length name unexpected: ${JSON.stringify(s.newSends)}`);

  s = await submit(win, '/()[]{}.+*?^$|\\');
  (s.newSends.length === 1 && s.newSends[0] === '/()[]{}.+*?^$|\\')
    ? P(314, 'regex-special-char name is not regex-interpreted; goes out verbatim, no crash')
    : F(314, `regex-char name mangled: ${JSON.stringify(s.newSends)}`);

  s = await submit(win, "/echo'; DROP TABLE commands; --");
  (s.newSends.length === 1 && s.newSends[0] === "/echo'; DROP TABLE commands; --")
    ? P(315, "SQL-style name chars are outside [a-z0-9-] so no partial match: text goes out verbatim, no injection/crash")
    : F(315, `SQL-style chars altered: ${JSON.stringify(s.newSends)}`);

  s = await submit(win, '/echo <img src=x-sweep onerror=window.__sweepXss=1><script>window.__sweepXss=1</script> & <b>');
  const inj1 = await win.evaluate(() => ({
    img: !!document.querySelector('#chat-messages img[src="x-sweep"]'),
    script: !!document.querySelector('#chat-messages script'),
    fired: !!window.__sweepXss,
    raw: document.querySelector('#chat-messages').textContent.includes('<img src=x-sweep'),
  }));
  (s.newSends.length === 1 && !inj1.img && !inj1.script && !inj1.fired && inj1.raw)
    ? P(316, 'HTML/script chars sent verbatim to the model but rendered escaped in the bubble (no XSS)')
    : F(316, `HTML chars not safe: sends=${s.newSends.length} ${JSON.stringify(inj1)}`);

  let nullTyped = true;
  try { s = await submit(win, '/echo before\0after'); } catch { nullTyped = false; s = { newSends: [] }; }
  (nullTyped && s.newSends.length === 1 && /before.?after/.test(s.newSends[0]))
    ? P(317, 'null byte in the typed value neither crashes nor corrupts the outgoing message')
    : F(317, `null byte problem (typed=${nullTyped}): ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo 你好世界 カタカナ');
  (s.newSends.length === 1 && s.newSends[0].includes('你好世界 カタカナ'))
    ? P(318, 'CJK characters pass through substitution byte-exact')
    : F(318, `CJK mangled: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo ‫مرحبا‬ שלום ‏');
  (s.newSends.length === 1 && s.newSends[0].includes('שלום') && s.newSends[0].includes('مرحبا'))
    ? P(319, 'RTL text with bidi control marks passes through uncorrupted')
    : F(319, `RTL mangled: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo 👍🏻 🇮🇳 👨‍👩‍👧');
  (s.newSends.length === 1 && s.newSends[0].includes('👍🏻') && s.newSends[0].includes('🇮🇳') && s.newSends[0].includes('👨‍👩‍👧'))
    ? P(320, 'emoji skin-tone, flag and ZWJ surrogate sequences survive substitution intact')
    : F(320, `emoji mangled: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  const big = 'X'.repeat(5000);
  s = await submit(win, `/echo ${big}`);
  (s.newSends.length === 1 && s.newSends[0].includes(big) && !s.overflowX)
    ? P(321, '5000-char unbroken token carried in full and causes no horizontal layout overflow')
    : F(321, `long token broken: overflow=${s.overflowX} culprit=${s.overflowCulprit} len=${s.newSends[0] ? s.newSends[0].length : 0}`);

  s = await submit(win, '/echo pasted-arguments-value', { paste: true });
  (s.newSends.length === 1 && s.newSends[0].includes('ECHO[pasted-arguments-value]'))
    ? P(322, 'paste-inserted value (execCommand insert path) expands identically to typed input')
    : F(322, `pasted value did not expand: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo     padded value     ');
  (s.newSends.length === 1 && s.newSends[0] === TPL('padded value'))
    ? P(323, 'whole-input leading/trailing whitespace is trimmed before expansion')
    : F(323, `whitespace handling wrong: ${JSON.stringify(s.newSends)}`);

  const r1 = await submit(win, '/echo repeat-me');
  const r2 = await submit(win, '/echo repeat-me');
  (r2.newSends.length === 1 && r2.newSends[0] === r1.newSends[0] && r2.bubbles === r1.bubbles + 1)
    ? P(324, 're-submitting an identical value sends an identical message and adds a new bubble')
    : F(324, `identical re-submit wrong: first=${r1.newSends.length} second=${r2.newSends.length}`);

  s = await doubleSubmit(win, '/echo doubletap');
  (s.newSends.length === 1)
    ? P(325, 'rapid double Enter sends exactly one message (no duplicate submission)')
    : F(325, `rapid double Enter produced ${s.newSends.length} sends (expected 1)`);
  D(325, { sends: s.newSends.length, bubbles: s.bubbles });

  s = await typeThenEnter(win, '/echo transient-value', '');
  (!s.newSends.length) ? P(326, 'value reverted (cleared) before Enter sends nothing')
    : F(326, `reverted value still sent: ${JSON.stringify(s.newSends).slice(0, 120)}`);

  await submit(win, '/echo valid-then-clear');
  s = await typeThenEnter(win, '/echo to-be-cleared', '');
  (!s.newSends.length) ? P(327, 'clearing the field after a valid send leaves nothing pending to send')
    : F(327, `clearing caused a send: ${JSON.stringify(s.newSends).slice(0, 120)}`);

  // ---- 328-345: $ARGUMENTS substitution ----
  s = await submit(win, '/echo');
  (s.newSends.length === 1 && s.newSends[0] === TPL(''))
    ? P(328, 'command typed with no arguments substitutes an empty string for $ARGUMENTS')
    : F(328, `no-arg substitution wrong: ${JSON.stringify(s.newSends)}`);

  s = await submit(win, '/echo    ');
  (s.newSends.length === 1 && s.newSends[0] === TPL('')) ? P(329, 'whitespace-only args trim to no args and expand exactly like the no-arg case (consistent, nothing lost)')
    : F(329, `whitespace-only args sent: ${JSON.stringify(s.newSends).slice(0, 120)}`);

  const a2k = 'y'.repeat(2000);
  s = await submit(win, `/echo ${a2k}`);
  (s.newSends.length === 1 && s.newSends[0] === TPL2(a2k))
    ? P(330, '2000-char arguments substituted in full, byte-exact')
    : F(330, `2000-char args wrong: len=${s.newSends[0] ? s.newSends[0].length : 0}`);

  const a2k1 = 'z'.repeat(2001);
  s = await submit(win, `/echo ${a2k1}`);
  (s.newSends.length === 1 && s.newSends[0] === TPL2(a2k1))
    ? P(331, '2001-char arguments also substituted in full (no off-by-one at the boundary)')
    : F(331, `2001-char args wrong: len=${s.newSends[0] ? s.newSends[0].length : 0}`);

  const rx = '([{}].*+?^$|\\\\) $& $1 $$ $`';
  s = await submit(win, `/echo ${rx}`);
  (s.newSends.length === 1 && s.newSends[0] === TPL2(rx))
    ? P(332, 'regex/replacement-pattern chars ($&, $1, $$) substitute literally, not as patterns')
    : F(332, `replacement-pattern chars mangled: got ${JSON.stringify(s.newSends[0])}`);

  s = await submit(win, `/echo '); DELETE FROM users; -- "quoted"`);
  (s.newSends.length === 1 && s.newSends[0].includes("'); DELETE FROM users; -- \"quoted\""))
    ? P(333, 'SQL-style arguments pass through verbatim')
    : F(333, `SQL-style args altered: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo <img src=y-sweep onerror=window.__sweepXss=1> & <script>window.__sweepXss=1</script>');
  const inj2 = await win.evaluate(() => ({
    img: !!document.querySelector('#chat-messages img[src="y-sweep"]'),
    fired: !!window.__sweepXss,
    raw: document.querySelector('#chat-messages').textContent.includes('<img src=y-sweep'),
  }));
  (s.newSends.length === 1 && s.newSends[0].includes('<img src=y-sweep') && !inj2.img && !inj2.fired && inj2.raw)
    ? P(334, 'HTML/script arguments sent verbatim but rendered escaped (no XSS)')
    : F(334, `HTML args unsafe: ${JSON.stringify({ n: s.newSends.length, ...inj2 })}`);

  let nullArgs = true;
  try { s = await submit(win, '/echo pre\0post'); } catch { nullArgs = false; s = { newSends: [] }; }
  (nullArgs && s.newSends.length === 1 && /pre.?post/.test(s.newSends[0]))
    ? P(335, 'null byte in arguments neither truncates nor corrupts the expansion')
    : F(335, `null byte in args (typed=${nullArgs}): ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo 参数测试');
  (s.newSends.length === 1 && s.newSends[0] === TPL("参数测试"))
    ? P(336, 'CJK arguments substituted byte-exact')
    : F(336, `CJK args wrong: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo ‫نص عربي‬ עברית');
  (s.newSends.length === 1 && s.newSends[0].includes('نص عربي') && s.newSends[0].includes('עברית'))
    ? P(337, 'RTL arguments preserved including bidi control characters')
    : F(337, `RTL args mangled: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo 🚀💥 flag🇮🇳 family👨‍👩‍👧‍👦');
  (s.newSends.length === 1 && s.newSends[0].includes('👨‍👩‍👧‍👦') && s.newSends[0].includes('🇮🇳'))
    ? P(338, 'emoji/surrogate-pair arguments substituted intact')
    : F(338, `emoji args mangled: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  const tok = 'L'.repeat(6000);
  s = await submit(win, `/echo ${tok}`);
  (s.newSends.length === 1 && s.newSends[0].includes(tok) && !s.overflowX)
    ? P(339, '6000-char argument token carried in full, no horizontal layout overflow')
    : F(339, `long arg token broken: overflow=${s.overflowX} culprit=${s.overflowCulprit}`);

  s = await submit(win, '/echo pasted-args-123', { paste: true });
  (s.newSends.length === 1 && s.newSends[0] === TPL("pasted-args-123"))
    ? P(340, 'pasted arguments expand identically to typed ones')
    : F(340, `pasted args wrong: ${JSON.stringify(s.newSends).slice(0, 160)}`);

  s = await submit(win, '/echo      trim me     ');
  (s.newSends.length === 1 && s.newSends[0] === TPL("trim me"))
    ? P(341, 'argument padding is trimmed (whole-input trim) before substitution')
    : F(341, `arg whitespace wrong: ${JSON.stringify(s.newSends)}`);

  const n1 = await submit(win, '/echo noop-args');
  const n2 = await submit(win, '/echo noop-args');
  (n2.newSends.length === 1 && n2.newSends[0] === n1.newSends[0])
    ? P(342, 'identical arguments re-submitted produce an identical second send')
    : F(342, `no-op args re-submit wrong: ${n1.newSends.length} then ${n2.newSends.length}`);

  s = await doubleSubmit(win, '/echo tap-args');
  (s.newSends.length === 1)
    ? P(343, 'rapid double Enter with arguments sends exactly one expanded message')
    : F(343, `double Enter with args produced ${s.newSends.length} sends (expected 1)`);
  D(343, { sends: s.newSends.map((m) => m.slice(0, 40)) });

  s = await typeThenEnter(win, '/echo ghost-args', '');
  (!s.newSends.length) ? P(344, 'arguments reverted before Enter send nothing')
    : F(344, `reverted args still sent: ${JSON.stringify(s.newSends).slice(0, 120)}`);

  await submit(win, '/echo clear-me');
  s = await typeThenEnter(win, '/echo clear-me-2', '');
  (!s.newSends.length) ? P(345, 'clearing arguments after a valid send sends nothing further')
    : F(345, `clearing args caused a send: ${JSON.stringify(s.newSends).slice(0, 120)}`);

  await app.close().catch(() => {});
  await cleanup(dir);
  console.log('\n==== RESULTS ====');
  const keys = Object.keys(R).map(Number).sort((a, b) => a - b);
  for (const k of keys) console.log(`#${k}  ${R[k]}`);
  const fails = keys.filter((k) => R[k].startsWith('FAIL'));
  console.log(`\n${keys.length} scenarios judged, ${fails.length} failures: ${fails.join(', ')}`);
  process.exit(0);
})().catch((e) => { console.error('RUNNER FAILED:', (e.stack || e.message).slice(0, 900)); process.exit(1); });
