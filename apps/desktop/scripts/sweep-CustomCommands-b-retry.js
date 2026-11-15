// Isolated re-run of the flaky scenarios (325, 336, 342) -- in the full run
// they intermittently produce 0 sends because each turn queues behind the
// previous one while the local model errors slowly.
const path = require('node:path');
const fs = require('node:fs/promises');
const { makeWorkspace, launch, submit, drain, doubleSubmit, cleanup } = require('./sweep-CustomCommands-lib');
(async () => {
  const { dir, cmdDir } = await makeWorkspace('retry');
  await fs.writeFile(path.join(cmdDir, 'echo.md'), '# Echo command\nSay exactly ECHO[$ARGUMENTS]END', 'utf8');
  const { app, win } = await launch(dir);
  let pass = 0, fail = 0;
  // 325 rapid double submit
  let s = await doubleSubmit(win, '/echo doubletap');
  s.newSends.length === 1 ? (pass++, console.log('  PASS  #325 double Enter -> exactly 1 send (' + JSON.stringify(s.newSends[0]).slice(0, 50) + ')'))
    : (fail++, console.log('  FAIL  #325 sends=' + s.newSends.length));
  // 336 CJK arguments
  s = await submit(win, '/echo 参数测试');
  s.newSends.length === 1 && s.newSends[0] === '# Echo command\nSay exactly ECHO[参数测试]END'
    ? (pass++, console.log('  PASS  #336 CJK args substituted byte-exact'))
    : (fail++, console.log('  FAIL  #336 ' + JSON.stringify(s.newSends).slice(0, 140)));
  // 342 identical re-submit
  const a = await submit(win, '/echo noop-args');
  const b = await submit(win, '/echo noop-args');
  b.newSends.length === 1 && b.newSends[0] === a.newSends[0]
    ? (pass++, console.log('  PASS  #342 identical re-submit -> identical second send'))
    : (fail++, console.log('  FAIL  #342 ' + a.newSends.length + ' then ' + b.newSends.length));
  await app.close().catch(() => {});
  await cleanup(dir);
  console.log(`retry: ${pass} pass, ${fail} fail`);
})().catch((e) => { console.error('RETRY FAILED:', (e.stack || e.message).slice(0, 400)); process.exit(1); });
