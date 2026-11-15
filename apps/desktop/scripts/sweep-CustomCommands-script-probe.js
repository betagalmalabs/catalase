// Probe: does an inline <script> in the typed command text get EXECUTED?
const path = require('node:path');
const fs = require('node:fs/promises');
const { makeWorkspace, launch, submit, drain, cleanup } = require('./sweep-CustomCommands-lib');
(async () => {
  const { dir, cmdDir } = await makeWorkspace('scriptprobe');
  await fs.writeFile(path.join(cmdDir, 'echo.md'), '# Echo\nSay exactly ECHO[$ARGUMENTS]END', 'utf8');
  const { app, win } = await launch(dir);
  await win.evaluate(() => {
    window.__scriptHit = null;
    window.__sweepXss = 0;
    // Track any script element ever inserted
    const obs = new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.tagName === 'SCRIPT' && /sweepXss/.test(n.textContent || '')) {
          window.__scriptHit = { parent: n.parentElement ? (n.parentElement.id || n.parentElement.className || n.parentElement.tagName) : 'detached', text: (n.textContent || '').slice(0, 80) };
        }
      }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  });
  await drain(win);
  await submit(win, '/echo <script>window.__sweepXss=1<\/script> tail');
  await new Promise((r) => setTimeout(r, 12000));
  console.log(await win.evaluate(() => ({ fired: window.__sweepXss, scriptHit: window.__scriptHit, bubble: ([...document.querySelectorAll('#chat-messages .chat-bubble-user')].pop() || {}).outerHTML?.slice(0, 300), lastAssistant: ([...document.querySelectorAll('#chat-messages .chat-bubble-assistant, .chat-bubble')].pop() || {}).outerHTML?.slice(0, 300) })));
  await app.close().catch(() => {});
  await cleanup(dir);
})().catch((e) => { console.error('PROBE FAILED:', (e.stack || e.message).slice(0, 500)); process.exit(1); });
