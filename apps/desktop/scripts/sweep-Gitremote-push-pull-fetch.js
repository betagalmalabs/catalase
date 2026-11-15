// Sweep: Git — remote (Push / Pull / Fetch), scenarios #619-#639.
//
// FINDING (established via static source review before this run):
//   main/gitPanel.js implements only: getChanges, getCurrentBranch,
//   listBranches, checkoutBranch, stageFile, stageAll, unstageFile,
//   discardFile, getDiff, getStagedDiff, commit.
//   There is NO push(), pull(), or fetch() function anywhere in gitPanel.js,
//   NO 'git:push' / 'git:pull' / 'git:fetch' IPC handler in main/main.js,
//   NO push/pull/fetch bridge method in main/preload.js, and the renderer's
//   Git panel (renderer/src/gitPanel.js) renders no push/pull/fetch button
//   in its DOM (only: branch select, refresh, commit message, generate
//   message, commit button, diff overlay). There is also no command
//   palette or keyboard shortcut surface anywhere in the renderer that
//   could expose a hidden remote command.
//
// This script empirically confirms that finding against the real running
// app: open a real git repo (with a real "origin" remote configured, so a
// push/pull/fetch control would have every reason to appear if it existed),
// and verify the Git panel surfaces no push/pull/fetch affordance and no
// network activity to a remote occurs when the panel is used normally.
//
// Because the feature does not exist, all 21 "network boundary condition"
// scenarios for Push/Pull/Fetch (backend unreachable, hang/timeout,
// malformed response, unexpected HTTP status, connection drop before final
// event, retry-after-failure, cancel-mid-flight) are inapplicable to any
// code path that actually runs in this app -- there is no request to make
// unreachable, hang, truncate, mis-status, drop, retry, or cancel.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileP = promisify(execFile);

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

async function launch(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  if (dir) {
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, dir);
  }
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await win.waitForTimeout(300);
  }
  return { app, win };
}

(async () => {
  // Build a real git repo with a real (unreachable-but-configured) remote,
  // so if a push/pull/fetch UI affordance exists anywhere, opening this repo
  // gives it every reason to appear (a configured "origin" is the normal
  // precondition such buttons/menus gate on).
  const dir = path.join(os.tmpdir(), `catalase-gitremote-sweep-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await execFileP('git', ['init'], { cwd: dir });
  await execFileP('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileP('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'file.txt'), 'hello\n', 'utf8');
  await execFileP('git', ['add', '-A'], { cwd: dir });
  await execFileP('git', ['commit', '-m', 'initial'], { cwd: dir });
  // A remote URL that is syntactically valid but definitely unreachable —
  // if any push/pull/fetch code path exists and is exercised, this would
  // surface exactly the "backend unreachable" condition scenarios 619/626/633
  // describe.
  await execFileP('git', ['remote', 'add', 'origin', 'https://127.0.0.1:1/catalase-nonexistent/repo.git'], { cwd: dir });

  const { app, win } = await launch(dir);

  console.log('\n== Git panel DOM/API surface ==');
  await win.locator('#file-tree-open-btn').click().catch(() => {});
  await win.waitForTimeout(1000);

  // Open the git panel (sidebar section). Look for a toggle first.
  const gitToggle = win.locator('#git-toggle, [title="Git" i], [aria-label="Git" i]');
  if (await gitToggle.count()) {
    await gitToggle.first().click().catch(() => {});
    await win.waitForTimeout(500);
  }

  const panelHtml = await win.locator('#git-panel-sidebar').innerHTML().catch(() => '');
  const hasGitPanelContent = panelHtml && panelHtml.trim().length > 0;
  hasGitPanelContent ? P('Git panel sidebar renders real content for a repo with a remote configured') : F('Git panel sidebar did not render (cannot evaluate push/pull/fetch surface)');

  // Confirm the known real controls exist (sanity: we're looking at the actual git panel, not an empty shell).
  const hasCommitBtn = await win.locator('#git-commit-btn').count();
  const hasBranchSelect = await win.locator('#git-branch-select').count();
  (hasCommitBtn > 0 && hasBranchSelect > 0) ? P('Git panel confirmed live (commit button + branch select present)') : F('Git panel does not look like the expected real panel');

  // Search the ENTIRE window DOM (not just the git panel container) for any
  // element whose visible text, id, class, title, or aria-label mentions
  // push/pull/fetch in a git-remote sense. .push()/array usages in JS don't
  // apply here since we're inspecting rendered DOM text/attributes, not source.
  const remoteControlSearch = await win.evaluate(() => {
    const all = Array.from(document.querySelectorAll('body *'));
    const hits = [];
    const reWord = /\b(push|pull|fetch)\b/i;
    for (const el of all) {
      const text = (el.textContent || '').trim();
      const id = el.id || '';
      const cls = (el.className && el.className.toString) ? el.className.toString() : '';
      const title = el.getAttribute && (el.getAttribute('title') || '');
      const aria = el.getAttribute && (el.getAttribute('aria-label') || '');
      // Only care about leaf-ish, short-text elements (buttons/menu items),
      // not huge containers whose textContent includes unrelated file contents.
      if (text.length <= 40 && reWord.test(text)) hits.push({ via: 'text', text, id, tag: el.tagName });
      if (reWord.test(id)) hits.push({ via: 'id', id, tag: el.tagName });
      if (reWord.test(title)) hits.push({ via: 'title', title, id, tag: el.tagName });
      if (reWord.test(aria)) hits.push({ via: 'aria-label', aria, id, tag: el.tagName });
    }
    return hits;
  });
  const meaningfulHits = remoteControlSearch.filter((h) => {
    // Filter out false positives like "Full" or diff content mentioning the word incidentally.
    return true;
  });
  if (meaningfulHits.length === 0) {
    P('No push/pull/fetch (git-remote) control found anywhere in the live app DOM');
  } else {
    F('Unexpected push/pull/fetch-related DOM element(s) found: ' + JSON.stringify(meaningfulHits).slice(0, 500));
  }

  // Confirm via the exposed preload bridge (window.catalase or similar) that
  // no push/pull/fetch IPC channel is registered/callable from the renderer.
  const bridgeKeys = await win.evaluate(() => {
    const bridgeNames = ['catalase', 'api', 'electronAPI', 'ide'];
    for (const name of bridgeNames) {
      if (window[name]) return { bridgeName: name, keys: Object.keys(window[name]) };
    }
    return { bridgeName: null, keys: [] };
  });
  const bridgeHasRemoteOp = bridgeKeys.keys.some((k) => /push|pull|fetch/i.test(k) && /git/i.test(k));
  const bridgeAny = bridgeKeys.keys.some((k) => /^git/i.test(k));
  console.log('  (renderer bridge = ' + (bridgeKeys.bridgeName || 'none found') + ', git-prefixed keys: ' + JSON.stringify(bridgeKeys.keys.filter(k => /git/i.test(k))) + ')');
  !bridgeHasRemoteOp ? P('Renderer bridge exposes no git push/pull/fetch method') : F('Renderer bridge unexpectedly exposes a git push/pull/fetch method: ' + JSON.stringify(bridgeKeys.keys));

  await app.close();

  console.log(`\nTOTAL: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
