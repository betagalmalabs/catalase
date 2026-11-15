// Hunt the sink: hook innerHTML/insertAdjacentHTML/outerHTML setters and
// document.write, log any assignment containing the RAW (unescaped) payload.
const path = require('node:path');
const fs = require('node:fs/promises');
const { makeWorkspace, launch, submit, drain, cleanup } = require('./sweep-CustomCommands-lib');
(async () => {
  const { dir, cmdDir } = await makeWorkspace('sinkhunt');
  await fs.writeFile(path.join(cmdDir, 'echo.md'), '# Echo\nSay exactly ECHO[$ARGUMENTS]END', 'utf8');
  const { app, win } = await launch(dir);
  await win.evaluate(() => {
    window.__sinks = [];
    const rawNeedle = '<img src=x-sweep';
    const note = (kind, target, stack) => {
      window.__sinks.push({ kind, target: (target && (target.id || target.className || target.tagName)) || String(target), stack: (stack || '').split('\n').slice(1, 6).join(' | ').slice(0, 500) });
    };
    const d = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    Object.defineProperty(Element.prototype, 'innerHTML', {
      configurable: true,
      set(v) {
        if (typeof v === 'string' && v.includes(rawNeedle)) note('innerHTML', this, new Error().stack);
        return d.set.call(this, v);
      },
      get() { return d.get.call(this); },
    });
    for (const proto of [Element.prototype, Document.prototype, DocumentFragment.prototype]) {
      const m = proto.insertAdjacentHTML;
      if (m) proto.insertAdjacentHTML = function (pos, v) { if (typeof v === 'string' && v.includes(rawNeedle)) note('insertAdjacentHTML', this, new Error().stack); return m.call(this, pos, v); };
    }
    const od = Object.getOwnPropertyDescriptor(Node.prototype, 'outerHTML');
    if (od && od.set) Object.defineProperty(Element.prototype, 'outerHTML', { configurable: true, set(v) { if (typeof v === 'string' && v.includes(rawNeedle)) note('outerHTML', this, new Error().stack); return od.set.call(this, v); }, get() { return od.get.call(this); } });
  });
  await drain(win);
  await submit(win, '/echo <img src=x-sweep onerror=window.__sweepXss=1><script>window.__sweepXss=1<\/script> & <b>');
  await new Promise((r) => setTimeout(r, 20000));
  console.log(JSON.stringify(await win.evaluate(() => window.__sinks), null, 1).slice(0, 2500));
  await app.close().catch(() => {});
  await cleanup(dir);
})().catch((e) => { console.error('PROBE FAILED:', (e.stack || e.message).slice(0, 500)); process.exit(1); });
