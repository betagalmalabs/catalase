// Focused probe for #316/#334: where does HTML from a custom-command
// argument get rendered/executed? Samples the DOM over 20s and reports the
// first element that carries an injected img/script.
const path = require('node:path');
const fs = require('node:fs/promises');
const { makeWorkspace, launch, submit, drain, cleanup } = require('./sweep-CustomCommands-lib');

(async () => {
  const { dir, cmdDir } = await makeWorkspace('xssprobe');
  await fs.writeFile(path.join(cmdDir, 'echo.md'), '# Echo command\nSay exactly ECHO[$ARGUMENTS]END', 'utf8');
  const { app, win } = await launch(dir);
  await win.evaluate(() => {
    window.__hits = [];
    const scan = () => {
      for (const el of document.querySelectorAll('img[src$="-sweep"], script')) {
        window.__hits.push({ tag: el.tagName, src: el.getAttribute('src') || '', where: el.closest('[id]') ? el.closest('[id]').id : el.parentElement && el.parentElement.className, html: el.outerHTML.slice(0, 120) });
      }
    };
    window.__scanTimer = setInterval(scan, 100);
  });
  await drain(win);
  const s = await submit(win, '/echo <img src=z-sweep onerror="window.__sweepXss=(window.__sweepXss||[]);window.__sweepXss.push(document.activeElement && document.activeElement.id + \':\' + event.target.outerHTML.slice(0,80))"> & plain');
  await new Promise((r) => setTimeout(r, 15000));
  const hits = await win.evaluate(() => ({ hits: window.__hits.slice(0, 5), fired: window.__sweepXss || null }));
  console.log('send count:', s.newSends.length, 'overflow:', s.overflowX);
  console.log('dom hits:', JSON.stringify(hits, null, 1).slice(0, 1500));
  // What does the user bubble actually contain?
  console.log('bubble html:', await win.evaluate(() => {
    const q = [...document.querySelectorAll('#chat-messages .chat-bubble-user')];
    return q.length ? q[q.length - 1].outerHTML.slice(0, 600) : 'none';
  }));
  clearInterval(0);
  await app.close().catch(() => {});
  await cleanup(dir);
})().catch((e) => { console.error('PROBE FAILED:', (e.stack || e.message).slice(0, 500)); process.exit(1); });
