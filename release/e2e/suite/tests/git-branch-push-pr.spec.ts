import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { SourceControlPanel } from '../page-objects/SourceControlPanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * Session branch, push, and "create PR" — new in 1.0.0 (gitPanel.js createAndCheckoutBranch
 * and push, the new prPanel.js, three git:* IPC handlers, and three Source Control buttons).
 *
 * prPanel.js is candid that publishing a PR "has NOT been end-to-end verified against a
 * live GitHub repo". A black-box suite cannot do that either without a real GitHub remote
 * and credentials, so this spec covers everything short of it, which is most of the logic:
 *   - branch creation, and re-selecting a branch that already exists;
 *   - a real push, to a LOCAL bare repository standing in for the remote;
 *   - every PR failure path reachable without GitHub: empty title, detached HEAD, no
 *     remote at all, and a push that succeeds followed by `gh` failing.
 *
 * Asserted on error CODES through the preload API, as in git-error-mapping.spec.ts: the
 * codes are the contract, toast copy is not. The buttons themselves are checked for
 * presence only, because each opens a text prompt before doing anything.
 */

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function tempDir(name: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `catalase-${name}-`)));
}

function rmBestEffort(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ai-backend may hold handles on an indexed folder; leave it to the OS temp sweep.
  }
}

function initRepo(name: string): string {
  const repo = tempDir(name);
  fs.writeFileSync(path.join(repo, 'file.txt'), 'v1\n', 'utf-8');
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@catalase.local'], repo);
  git(['config', 'user.name', 'Catalase Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'initial'], repo);
  return repo;
}

type Result = { ok?: boolean; created?: boolean; url?: string; output?: string; error?: { code: string; message: string; hint?: string } };

function api(window: Page) {
  return {
    createBranch: (branch: string): Promise<Result> =>
      window.evaluate((b) => (window as any).catalase.git.createBranch(b), branch),
    push: (opts: Record<string, unknown>): Promise<Result> =>
      window.evaluate((o) => (window as any).catalase.git.push(o), opts),
    createPullRequest: (opts: Record<string, unknown>): Promise<Result> =>
      window.evaluate((o) => (window as any).catalase.git.createPullRequest(o), opts),
  };
}

async function open(repo: string) {
  const launched = await launchCatalaseWithFolder(repo);
  await new OnboardingModal(launched.window).dismissIfPresent();
  await expect(new WorkspacePanel(launched.window).fileTreeItem('file.txt')).toBeVisible({ timeout: 30_000 });
  return launched;
}

test('the Source Control panel offers session-branch, push and create-PR actions', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const repo = initRepo('scm-buttons');
  const { app, window } = await open(repo);
  try {
    const sc = new SourceControlPanel(window);
    await expect(sc.newSessionBranchButton).toBeVisible({ timeout: 15_000 });
    await expect(sc.pushButton).toBeVisible();
    await expect(sc.createPrButton).toBeVisible();
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});

/**
 * `git checkout -b` fails on an existing branch, so the app checks first and treats an
 * existing name as a plain switch. Both halves matter: without the check, reopening a
 * session that already has its branch would report a failure.
 */
test('createBranch creates and switches, and re-selects an existing branch without error', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const repo = initRepo('create-branch');
  const { app, window } = await open(repo);
  try {
    const g = api(window);

    const created = await g.createBranch('catalase/session-test');
    expect(created.error, JSON.stringify(created.error)).toBeUndefined();
    expect(created).toMatchObject({ ok: true, created: true });
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe('catalase/session-test');

    git(['checkout', '-q', 'main'], repo);
    const again = await g.createBranch('catalase/session-test');
    expect(again.error, JSON.stringify(again.error)).toBeUndefined();
    expect(again.ok).toBe(true);
    expect(again.created, 'an existing branch is switched to, not re-created').toBeFalsy();
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe('catalase/session-test');

    const invalid = await g.createBranch('bad..name');
    expect(invalid.error?.code, 'an invalid ref name must surface as an error').toBeTruthy();
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe('catalase/session-test');
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});

test('push really pushes the branch and sets upstream', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const repo = initRepo('push');
  const remote = tempDir('push-remote');
  git(['init', '-q', '--bare'], remote);
  git(['remote', 'add', 'origin', remote], repo);

  const { app, window } = await open(repo);
  try {
    const result = await api(window).push({ branch: 'main' });
    expect(result.error, JSON.stringify(result.error)).toBeUndefined();
    expect(result.ok).toBe(true);

    expect(git(['rev-parse', 'main'], remote), 'the remote should now have main').toBe(git(['rev-parse', 'main'], repo));
    expect(git(['rev-parse', '--abbrev-ref', 'main@{upstream}'], repo)).toBe('origin/main');
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
    rmBestEffort(remote);
  }
});

test('createPullRequest rejects an empty title and a detached HEAD before touching the remote', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const repo = initRepo('pr-precheck');
  const { app, window } = await open(repo);
  try {
    const g = api(window);
    expect((await g.createPullRequest({ title: '   ' })).error?.code).toBe('EMPTY_TITLE');

    git(['checkout', '-q', '--detach'], repo);
    expect((await g.createPullRequest({ title: 'A title' })).error?.code).toBe('DETACHED_HEAD');
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});

test('createPullRequest in a repo with no remote fails without creating anything', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const repo = initRepo('pr-no-remote');
  const { app, window } = await open(repo);
  try {
    const result = await api(window).createPullRequest({ title: 'A title', body: 'b' });
    await testInfo.attach('no-remote-result', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    expect(result.url).toBeUndefined();
    expect(result.error?.code).toBeTruthy();
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});

/**
 * FIXED IN 1.0.2, kept as a regression test.
 *
 * In 1.0.0 createPullRequest pushed FIRST and only then looked for `gh`, so:
 *   - a repo with no remote produced gitPanel's generic GIT_ERROR carrying raw git text,
 *     and prPanel's friendly NO_REMOTE message was unreachable dead code;
 *   - a machine without `gh` got its branch published anyway, then an error.
 *
 * 1.0.2 preflights `gh --version`, `gh auth status` and `git remote get-url origin` before
 * pushing anything. The two tests below pin both halves: the right code, and no side effect.
 *
 * Which code comes back depends on the machine, and that is the point of the order: the
 * first genuinely blocking condition wins. With no `gh` installed (this machine) that is
 * GH_CLI_NOT_INSTALLED even when the remote is also missing.
 */
test('createPullRequest preflights instead of pushing, and never publishes the branch', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  // Premise is a machine where gh cannot create the PR. With gh installed AND signed in the
  // preflights pass, the push legitimately happens, and gh then fails on the non-GitHub
  // remote (reported as GH_NOT_AUTHENTICATED: see 0.0.4 report, E3).
  const ghUsable = (() => { try { execFileSync('gh', ['auth', 'status'], { stdio: 'ignore' }); return true; } catch { return false; } })();
  test.skip(ghUsable, 'gh is installed and signed in on this machine, so the preflights pass by design');
  const repo = initRepo('pr-preflight');
  const remote = tempDir('pr-preflight-remote');
  git(['init', '-q', '--bare'], remote);
  git(['remote', 'add', 'origin', remote], repo);

  const { app, window } = await open(repo);
  try {
    const result = await api(window).createPullRequest({ title: 'A title', body: 'b' });
    await testInfo.attach('preflight-result', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });

    // gh is not installed here, so that is the blocking condition; on a machine with gh it
    // would be the auth or remote check instead. All are preflight codes, none is a push error.
    expect(['GH_CLI_NOT_INSTALLED', 'GH_NOT_AUTHENTICATED', 'NO_REMOTE']).toContain(result.error?.code);
    expect(result.url).toBeUndefined();

    // The real fix: nothing reached the remote. `git rev-parse main` in the bare repo fails
    // when the branch was never pushed, which is exactly what should happen now.
    let pushedSha: string | null = null;
    try {
      pushedSha = git(['rev-parse', 'main'], remote);
    } catch {
      pushedSha = null;
    }
    expect(pushedSha, 'a failed PR must not leave the branch published on the remote').toBeNull();
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
    rmBestEffort(remote);
  }
});

/**
 * The no-remote path specifically. Only reachable once `gh` is installed and authenticated,
 * because the gh checks run first, so this skips itself rather than asserting something that
 * cannot happen on this machine.
 */
test('createPullRequest with no remote reports NO_REMOTE, not a raw git error', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const ghReady = (() => {
    try {
      execFileSync('gh', ['auth', 'status'], { stdio: 'ignore', timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  })();
  test.skip(!ghReady, 'needs the gh CLI installed and authenticated; the gh preflight fires first without it');

  const repo = initRepo('pr-no-remote-mapped');
  const { app, window } = await open(repo);
  try {
    const result = await api(window).createPullRequest({ title: 'A title', body: 'b' });
    await testInfo.attach('no-remote-result', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    expect(result.error?.code, result.error?.message).toBe('NO_REMOTE');
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});
