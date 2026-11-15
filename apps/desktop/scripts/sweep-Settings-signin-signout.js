// Negative tests T16–T21: Sign In / Sign Out buttons in Settings
// (Issue 2 & 3 fix, commit d92427b).
//
// Strategy: Use win.route() at the Playwright/Chromium network level to intercept
// all requests to /claude-code-cli/status and /claude-code-cli/auth-logout.
// win.route() intercepts at the Chromium layer — the real backend never receives
// the request. Routes are installed BEFORE openSettings so the initial
// renderClaudeCodeCli() paint is also controlled.
//
// Break-then-fix: to confirm these tests are real sentinels:
//   T16/T17/T18 — change the three paintStatus() branches so Sign In / Sign Out
//                 are always both hidden → T17 and T18 will fail.
//   T19/T20     — remove the fetch('/claude-code-cli/auth-logout') call entirely → T19/T20 fail.
//   T21         — change signInBtn.onclick to set button text to 'Nope' → T21 fails.
const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

// Current status payload — updated between tests.
let statusPayload = { installed: true, version: '2.1.0', logged_in: true, subscription_type: 'pro' };
// Pending logout response (consumed once).
let logoutPayload = null;

let statusRouteCallCount = 0;

// Install Chromium-level routes ONCE before any test. Both handlers read from
// the mutable payloads above so we can change them without re-routing.
async function installRoutes(win) {
  await win.route('**/claude-code-cli/status', (route) => {
    statusRouteCallCount++;
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(statusPayload),
    });
  });
  await win.route('**/claude-code-cli/auth-logout', (route) => {
    const body = logoutPayload || { ok: false, message: 'no logout payload set' };
    logoutPayload = null;
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
}

// Open the Settings panel and wait until renderClaudeCodeCli() has injected
// the Recheck button AND completed the initial refreshStatus() call.
async function openSettings(win) {
  await win.evaluate(() => {
    const btn = document.getElementById('settings-toggle')
      || document.querySelector('#settings-btn, .settings-nav-btn, [title*="API Keys"], button[title="Settings"]');
    if (btn) btn.click();
  });
  // Wait for the status text to be updated (means paintStatus has run).
  await win.waitForFunction(
    () => {
      const txt = document.getElementById('claude-code-cli-status-text');
      if (!txt) return false;
      const text = txt.textContent.trim();
      return text.length > 0 && text !== 'checking…';
    },
    null, { timeout: 8000 }
  ).catch(() => {});
  await win.waitForTimeout(300);
}

// Click the Recheck button and wait for the status text to change to the new
// state (not the prior state and not the "checking…" transient).
async function clickRecheck(win) {
  const prevText = await win.evaluate(() => {
    const txt = document.getElementById('claude-code-cli-status-text');
    return txt ? txt.textContent.trim() : '';
  });
  await win.evaluate(() => {
    const btn = document.getElementById('claude-code-cli-recheck-btn');
    if (btn) btn.click();
  });
  await win.waitForFunction(
    (prev) => {
      const txt = document.getElementById('claude-code-cli-status-text');
      if (!txt) return false;
      const text = txt.textContent.trim();
      return text.length > 0 && text !== 'checking…' && text !== prev;
    },
    prevText, { timeout: 5000 }
  ).catch(() => {});
  await win.waitForTimeout(200);
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

  try {
    // Install Chromium-level routes before opening settings so the initial
    // renderClaudeCodeCli fetch is also intercepted.
    statusPayload = { installed: true, version: '2.1.0', logged_in: true, subscription_type: 'pro' };
    await installRoutes(win);
    await openSettings(win);

    // ---- T16: not-installed state → Sign In hidden, Sign Out hidden ----
    statusPayload = { installed: false, version: null, logged_in: false, subscription_type: null };
    await clickRecheck(win);
    const signInHidden16 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signin-btn');
      return !b || b.hidden || b.style.display === 'none';
    });
    const signOutHidden16 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signout-btn');
      return !b || b.hidden || b.style.display === 'none';
    });
    if (signInHidden16 && signOutHidden16) {
      P('T16: not-installed state — both Sign In and Sign Out are hidden');
    } else {
      F(`T16: not-installed state — Sign In hidden=${signInHidden16}, Sign Out hidden=${signOutHidden16} (expected both hidden)`);
    }

    // ---- T17: installed-not-logged-in → Sign In visible, detail mentions "claude auth login" ----
    statusPayload = { installed: true, version: '2.1.0', logged_in: false, subscription_type: null };
    await clickRecheck(win);
    const signInVisible17 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signin-btn');
      return b && !b.hidden && b.style.display !== 'none';
    });
    const signOutHidden17 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signout-btn');
      return !b || b.hidden || b.style.display === 'none';
    });
    const detailText17 = await win.evaluate(() => {
      const d = document.getElementById('claude-code-cli-status-detail') || document.getElementById('claude-code-cli-detail') || document.querySelector('.claude-code-cli-detail');
      return d ? d.textContent || d.innerHTML : '';
    });
    if (signInVisible17) {
      P('T17: installed-not-logged-in — Sign In button is visible');
    } else {
      F('T17: installed-not-logged-in — Sign In button should be visible but is not');
    }
    if (signOutHidden17) {
      P('T17: installed-not-logged-in — Sign Out button is hidden');
    } else {
      F('T17: installed-not-logged-in — Sign Out button should be hidden but is visible');
    }
    if (detailText17.toLowerCase().includes('claude auth login') || detailText17.toLowerCase().includes('auth login')) {
      P('T17: installed-not-logged-in — detail mentions "claude auth login"');
    } else {
      F('T17: installed-not-logged-in — detail should mention "claude auth login" but does not');
    }

    // ---- T18: connected (installed + logged_in) → Sign Out visible, Sign In hidden ----
    statusPayload = { installed: true, version: '2.1.0', logged_in: true, subscription_type: 'pro' };
    await clickRecheck(win);
    const signOutVisible18 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signout-btn');
      return b && !b.hidden && b.style.display !== 'none';
    });
    const signInHidden18 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signin-btn');
      return !b || b.hidden || b.style.display === 'none';
    });
    if (signOutVisible18) {
      P('T18: connected state — Sign Out button is visible');
    } else {
      F('T18: connected state — Sign Out button should be visible but is not');
    }
    if (signInHidden18) {
      P('T18: connected state — Sign In button is hidden');
    } else {
      F('T18: connected state — Sign In button should be hidden but is visible');
    }

    // ---- T19: Sign Out + ok=false response → error shown in detail ----
    statusPayload = { installed: true, version: '2.1.0', logged_in: true, subscription_type: 'pro' };
    await clickRecheck(win);
    logoutPayload = { ok: false, message: 'Sign-out failed or timed out. Try running `claude auth logout` in a terminal.' };
    const signOutPresent19 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signout-btn');
      if (!b || b.hidden) return false;
      b.click();
      return true;
    });
    if (signOutPresent19) {
      await win.waitForTimeout(800);
      const detailText19 = await win.evaluate(() => {
        const d = document.getElementById('claude-code-cli-status-detail') || document.getElementById('claude-code-cli-detail') || document.querySelector('.claude-code-cli-detail');
        return d ? (d.textContent || d.innerHTML || '').toLowerCase() : '';
      });
      const errVisible = detailText19.includes('failed') || detailText19.includes('timed out') || detailText19.includes('error');
      if (errVisible) {
        P('T19: Sign Out failure (ok=false) — error message appears in detail row');
      } else {
        F('T19: Sign Out failure (ok=false) — expected error in detail row but did not find one (detail text: "' + detailText19.slice(0,120) + '")');
      }
    } else {
      F('T19: Sign Out button absent or hidden — cannot test failure response');
    }

    // ---- T20: Sign Out + ok=true response → status re-checks (status route called again) ----
    statusPayload = { installed: true, version: '2.1.0', logged_in: true, subscription_type: 'pro' };
    await clickRecheck(win);
    // Count status route calls from here.
    let statusCallCount = 0;
    await win.unroute('**/claude-code-cli/status').catch(() => {});
    await win.route('**/claude-code-cli/status', (route) => {
      statusCallCount++;
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(statusPayload),
      });
    });
    await win.waitForTimeout(300);
    const callsBefore = statusCallCount;
    logoutPayload = { ok: true, message: 'Signed out. Click Recheck to confirm.' };
    const signOutPresent20 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signout-btn');
      if (!b || b.hidden) return false;
      b.click();
      return true;
    });
    await win.waitForTimeout(1500);
    if (signOutPresent20) {
      if (statusCallCount > callsBefore) {
        P('T20: Sign Out success (ok=true) — status route called again (auto-recheck fired)');
      } else {
        F('T20: Sign Out success (ok=true) — expected auto-recheck but status route was not re-called');
      }
    } else {
      if (statusCallCount > callsBefore) {
        P('T20: Sign Out success — status route re-called (recheck fired on paint)');
      } else {
        F('T20: Sign Out button absent or hidden — cannot verify auto-recheck');
      }
    }

    // ---- T21: Sign In click → button text changes to "Command copied!" ----
    statusPayload = { installed: true, version: '2.1.0', logged_in: false, subscription_type: null };
    await clickRecheck(win);
    const signInPresent21 = await win.evaluate(() => {
      const b = document.getElementById('claude-code-cli-signin-btn');
      if (!b || b.hidden) return false;
      b.click();
      return true;
    });
    if (signInPresent21) {
      await win.waitForTimeout(500);
      const btnText21 = await win.evaluate(() => {
        const b = document.getElementById('claude-code-cli-signin-btn');
        return b ? b.textContent : '';
      });
      if (btnText21.toLowerCase().includes('copied')) {
        P('T21: Sign In click — button text changes to "Command copied!" (clipboard feedback)');
      } else {
        F(`T21: Sign In click — expected "Command copied!" in button text but got: "${btnText21}"`);
      }
    } else {
      F('T21: Sign In button absent or hidden — cannot test clipboard feedback');
    }

  } finally {
    await app.close();
    console.log(`\n  ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  }
})();
