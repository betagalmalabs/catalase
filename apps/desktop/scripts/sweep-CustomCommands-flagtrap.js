// Trap: define a setter on window.__sweepXss so if anything executes the
// payload we capture the exact stack/URL that did it.
const path = require('node:path');
const fs = require('node:fs/promises');
const { makeWorkspace, launch, submit, drain, cleanup } = require('./sweep-CustomCommands-lib');
(async () => {
  const { dir, cmdDir } = await makeWorkspace('flagtrap');
  await fs.writeFile(path.join(cmdDir, 'echo.md'), '# Echo\nSay exactly ECHO[$ARGUMENTS]END', 'utf8');
  const { app, win } = await launch(dir);
  await win.evaluate(() => {
    let v = 0;
    window.__trap = [];
    Object.defineProperty(window, '__sweepXss', {
      configurable: true,
      get() { return v; },
      set(x) {
        window.__trap.push({ x, stack: (new Error().stack || '').split('\n').slice(1, 5).join(' | ').slice(0, 400) });
        v = x;
      },
    });
  });
  await drain(win);
  await submit(win, '/echo <img src=x-sweep onerror=window.__sweepXss=1><script>window.__sweepXss=1<\/script> & <b>');
  await new Promise((r) => setTimeout(r, 20000));
  console.log(JSON.stringify(await win.evaluate(() => ({ trap: window.__trap, img: !!document.querySelector('#chat-messages img[src="x-sweep"]') })), null, 1));
  await app.close().catch(() => {});
  await cleanup(dir);
})().catch((e) => { console.error('PROBE FAILED:', (e.stack || e.message).slice(0, 500)); process.exit(1); });
