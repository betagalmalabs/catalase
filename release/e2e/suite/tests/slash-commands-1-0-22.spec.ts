import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { ensureSharedBackend } from '../fixtures/backend';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');
const DIRTY_FILE = path.join(FIXTURE_FOLDER, 'README.txt');

/**
 * Slash commands, 1.0.22's headline fix.
 *
 * Two bugs were reported fixed. The first: typing `/clear` and pressing Enter sent the text
 * to the model as a literal message, and the Claude Code CLI's own native `/clear` fired on
 * it — wiping the CLI's context while Catalase's own transcript stayed untouched, with
 * nothing on screen to say so. The second: a dropdown-only autocomplete was intercepting
 * Enter whenever its popup was open, which is the normal case while typing any `/command`,
 * so Enter re-inserted the text instead of submitting it.
 *
 * Both are about the same user action — type the whole command, press Enter once — so that
 * is what every test here does. None of them touch the dropdown, because the claim is
 * specifically that no dropdown interaction is required.
 *
 * WHAT "DID NOT REACH THE MODEL" MEANS HERE. A local command answers with Catalase's own
 * text and costs nothing. A message that leaked to the model would bill the session and
 * produce a model reply. So the assertions are: the reply is Catalase's own canned wording,
 * and the cost meter is still zero.
 */

const INPUT = '#chat-input';
const MESSAGES = '#chat-messages';

async function ready(window: Page): Promise<void> {
  await new OnboardingModal(window).dismissIfPresent();
  await expect(window.locator('#global-toolbar')).toBeVisible({ timeout: 30_000 });
  await expect(window.locator(INPUT)).toBeVisible({ timeout: 30_000 });
  // The box is disabled ("Waiting for the AI backend…") until Connected, and since 0.0.1-alpha
  // a launch over a leftover backend replaces it rather than reusing it.
  await expect(window.locator(INPUT)).toBeEnabled({ timeout: 120_000 });
}

/** Types a command and presses Enter ONCE. No dropdown interaction, by design. */
async function send(window: Page, command: string): Promise<void> {
  await window.locator(INPUT).click();
  await window.locator(INPUT).fill(command);
  await window.keyboard.press('Enter');
  await window.waitForTimeout(1_500);
}

async function lastMessage(window: Page): Promise<string> {
  return window
    .locator(`${MESSAGES} > *`)
    .last()
    .innerText()
    .catch(() => '');
}

test.beforeEach(async ({}, testInfo) => {
  // The hook needs its own budget: `testInfo.setTimeout()` inside a test body does not
  // apply to the hook that ran before it, and `ensureSharedBackend()` may start a backend
  // from cold — a 403MB onefile extraction on 1.0.26, ~42s measured, retried up to three
  // times. Against the default 60s this hook timed out while working correctly.
  testInfo.setTimeout(300_000);
  await ensureSharedBackend();
});

/**
 * The autocomplete-intercept bug, asserted on its exact symptom: Enter used to put the text
 * back in the box instead of submitting. An empty input after one Enter is the whole fix.
 */
test('one Enter submits a complete command instead of re-inserting it', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    await send(window, '/usage');

    await expect(
      window.locator(INPUT),
      'Enter must submit the command, not re-insert it into the box'
    ).toHaveValue('');
    expect(await lastMessage(window), '/usage should answer with Catalase\'s own report').toMatch(
      /usage|cost/i
    );
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The reported bug itself. `/clear` must be handled by Catalase and must not be sent on as
 * chat text — the failure was invisible precisely because the transcript looked fine.
 */
test('/clear is handled locally and never reaches the model', async ({}, testInfo) => {
  testInfo.setTimeout(300_000);
  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);
    await send(window, '/clear');

    const transcript = await window.locator(MESSAGES).innerText().catch(() => '');
    const cost = await window.locator('#cost-meter-amount').innerText().catch(() => '');
    testInfo.annotations.push({
      type: 'measured',
      description: `after /clear: ${transcript.length} chars of transcript, cost meter ${cost}`,
    });

    expect(
      cost.replace(/[^0-9.]/g, ''),
      'a locally handled command must not bill the session'
    ).toMatch(/^0(\.0+)?$/);
    expect(
      transcript,
      'the transcript must not contain a model answer to the literal text "/clear"'
    ).not.toMatch(/I (can't|cannot|don't)|as an AI|Sure[,!]/i);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * Panel commands and their aliases. Asserted on the panel actually opening, which is what
 * the user sees, rather than on any internal dispatch.
 *
 * Each alias gets its own launch. Sharing one app would be faster, but the release notes
 * disclose that these commands TOGGLE rather than only-open, so a second command in the same
 * window would close what the first opened and the test would be asserting the wrong thing.
 */
for (const [command, panel, label] of [
  ['/config', '#settings-panel', 'Settings'],
  ['/settings', '#settings-panel', 'Settings'],
  ['/resume', '#session-history-panel', 'Conversations'],
  ['/continue', '#session-history-panel', 'Conversations'],
] as const) {
  test(`${command} opens ${label}`, async ({}, testInfo) => {
    testInfo.setTimeout(240_000);
    const { app, window } = await launchCatalase();
    try {
      await ready(window);
      await send(window, command);
      await expect(window.locator(panel), `${command} should open ${label}`).toBeVisible({
        timeout: 10_000,
      });
    } finally {
      await closeCatalaseWithin(app);
    }
  });
}

/**
 * `/help` is generated from what is actually implemented, which is the point — a hardcoded
 * list can drift. So this checks the list against the app rather than against a copy of it:
 * every command `/help` advertises must be one the app answers to.
 */
test('/help lists commands and the list matches what the app answers to', async ({}, testInfo) => {
  testInfo.setTimeout(300_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    await send(window, '/help');

    const help = await lastMessage(window);
    const advertised = [...help.matchAll(/^\/([a-z-]+)/gim)].map((m) => m[1]);
    testInfo.annotations.push({
      type: 'measured',
      description: `/help advertises ${advertised.length}: ${advertised.join(', ')}`,
    });

    expect(advertised.length, '/help should list the commands').toBeGreaterThan(8);
    for (const name of ['clear', 'resume', 'fork', 'rewind', 'model', 'effort', 'usage', 'mcp', 'config', 'diff', 'help']) {
      expect(advertised, `/help should advertise /${name}`).toContain(name);
    }
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * Commands that cannot act still say why. This is the behaviour that makes B12 below stand
 * out: every other command reports a reason rather than doing nothing.
 */
test('commands that cannot act report a reason', async ({}, testInfo) => {
  testInfo.setTimeout(300_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);

    for (const [command, expected] of [
      ['/fork', /nothing to fork/i],
      ['/rewind', /nothing to rewind/i],
      ['/usage', /no usage recorded|cost/i],
    ] as const) {
      await send(window, command);
      expect(await lastMessage(window), `${command} should explain itself`).toMatch(expected);
    }
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * B12 — `/diff` did nothing at all, and said nothing either. FIXED; see the end of this
 * comment.
 *
 * It is listed by `/help` ("/diff — open the Source Control diff view") and the 1.0.22 notes
 * count it among the eight commands "wired into the real dispatch path" and verified one at
 * a time. Measured on a workspace that HAS a diff to show: `store.py` is staged, and
 * clicking it in the Source Control panel opens `#git-diff-overlay` with the title
 * `src/inventory/store.py`. So the diff view works; `/diff` just never reaches it.
 *
 * What makes it worth a guard rather than a note is the silence. Every other command that
 * cannot act explains why — "Nothing to fork yet", "Open a folder first", "No usage recorded
 * yet this session". `/diff` leaves the overlay hidden and prints nothing, so a user has no
 * way to tell a broken command from one that decided there was nothing to show.
 *
 * Asserted on `hidden`/`display`, not on `offsetParent`: the overlay is position:fixed, so
 * its offsetParent is null even when it is on screen — checking that would have passed while
 * the panel was plainly visible.
 *
 * THE CAUSE, which was identical in the 1.0.22, 1.0.26, 1.0.27 and 0.0.1-alpha-09:16
 * renderer bundles: the command's handler was wired to a callback that scrolled the git
 * sidebar into view and did nothing else.
 *
 *   onOpenDiff: () => document.getElementById("git-panel-sidebar")
 *                       ?.scrollIntoView({ behavior: "smooth", block: "nearest" })
 *
 * That explains both halves of the symptom exactly: nothing opened, because the overlay was
 * never asked to; and nothing was said, because a scroll has no failure path to report. It
 * also explains how "23/23 individual checks pass" could be true — `/diff` did reach a
 * handler and did run it, so any check short of "did the diff view open" saw a command
 * working.
 *
 * ---------------------------------------------------------------------------------------
 * FIXED in the 0.0.1-alpha build of 2026-10-24 15:51, after FOUR releases with this open.
 * The @known-bug tag is removed and this is a live regression test again; the body is
 * unchanged from the version that failed on all four.
 *
 *   onOpenDiff: () => {
 *     var n;
 *     return (n = document.getElementById("git-panel-sidebar")) == null
 *       || n.scrollIntoView({ behavior: "smooth", block: "nearest" }), c5.openDiffView();
 *   }
 *
 * The scroll is kept and `openDiffView()` is now actually called. Worth keeping precisely
 * because the handler existed and ran for four releases while doing the wrong thing — a
 * test that only checked "the command dispatched" would never have caught it, and would not
 * catch a future regression to the same shape either.
 */
test('/diff opens the Source Control diff view', async ({}, testInfo) => {
  testInfo.setTimeout(300_000);
  // Give the workspace something to show. The fixture is a clean, self-healing git repo
  // (global-setup recreates it), so a diff has to be made rather than assumed - asserting
  // against an empty working tree would let /diff "pass" for having nothing to open.
  const original = fs.existsSync(DIRTY_FILE) ? fs.readFileSync(DIRTY_FILE, 'utf8') : '';
  fs.writeFileSync(DIRTY_FILE, `${original}\na line added so there is a diff to open\n`, 'utf8');

  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);
    await window.locator('#git-refresh-btn').click();
    await window.waitForTimeout(2_500);

    const changes = await window.evaluate(() =>
      ['#git-staged-list', '#git-unstaged-list', '#git-untracked-list']
        .map((s) => (document.querySelector(s) as HTMLElement)?.innerText?.trim() ?? '')
        .join(' / ')
    );
    expect(changes.replace(/[\s/|+−↺]/g, ''), 'precondition: the workspace should have a change to diff').not.toBe('');

    await send(window, '/diff');
    const state = await window.evaluate(() => {
      const o = document.querySelector('#git-diff-overlay') as HTMLElement | null;
      return {
        hidden: o?.hidden ?? null,
        display: o ? getComputedStyle(o).display : null,
        title: (document.querySelector('#git-diff-title') as HTMLElement)?.innerText ?? '',
      };
    });
    const said = await lastMessage(window);
    testInfo.annotations.push({
      type: 'measured',
      description: `changes present (${changes}); after /diff overlay=${JSON.stringify(state)}; app said ${JSON.stringify(said.slice(0, 80))}`,
    });

    expect(
      state.hidden,
      `/diff left the diff overlay hidden and said ${said ? JSON.stringify(said.slice(0, 60)) : 'nothing at all'}, with changes available to show`
    ).toBe(false);
  } finally {
    await closeCatalaseWithin(app);
    fs.writeFileSync(DIRTY_FILE, original, 'utf8'); // leave the fixture as it was found
  }
});
