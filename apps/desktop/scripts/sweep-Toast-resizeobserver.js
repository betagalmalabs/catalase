// v1.0.1 regression coverage: tester obs 2 fix (toast.js's installGlobalErrorHandler
// now suppresses benign ResizeObserver loop warnings instead of surfacing them
// as a pinned "Something went wrong" toast). +ve: a genuine uncaught error
// still shows the toast. -ve: a real ResizeObserver loop warning does not.
const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

async function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await win.waitForTimeout(300);
  }
  return { app, win };
}

(async () => {
  const { app, win } = await launch();

  console.log('\n== Tester obs 2: ResizeObserver loop warnings are suppressed, real errors are not ==');

  // -ve: dispatch a real 'error' event carrying the exact ResizeObserver
  // loop message the browser itself produces (not synthetic wording), and
  // confirm no pinned toast appears.
  const beforeToastCount = await win.evaluate(() => document.querySelectorAll('.toast, [class*="toast"]').length);
  await win.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', {
      message: 'ResizeObserver loop completed with undelivered notifications.',
      error: new Error('ResizeObserver loop completed with undelivered notifications.'),
    }));
  });
  await win.waitForTimeout(500);
  const afterResizeObserverCount = await win.evaluate(() => document.querySelectorAll('.toast, [class*="toast"]').length);
  if (afterResizeObserverCount === beforeToastCount) {
    P('ResizeObserver loop warning produced no new toast');
  } else {
    F(`expected no new toast, but toast count went from ${beforeToastCount} to ${afterResizeObserverCount}`);
  }

  // +ve regression guard: a genuinely unrelated uncaught error still shows
  // the pinned toast as before.
  await win.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', {
      message: 'TypeError: something genuinely broke',
      error: new Error('TypeError: something genuinely broke'),
    }));
  });
  await win.waitForTimeout(500);
  const afterRealErrorCount = await win.evaluate(() => document.querySelectorAll('.toast, [class*="toast"]').length);
  if (afterRealErrorCount > afterResizeObserverCount) {
    P('genuine unrelated uncaught error still produces a toast (regression guard)');
  } else {
    F(`expected a new toast for a genuine error, toast count stayed at ${afterRealErrorCount}`);
  }

  await app.close().catch(() => {});

  console.log(`\nTOTAL: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
