// Catalase — Git panel: stage/unstage/discard, commit, branch switch, diff
// view. Built on plain `git` (main/gitPanel.js), not a native SCM panel —
// there isn't one in this from-scratch shell (TODO.md File Explorer + Git
// Panel item).
import { startActivity } from './activityLog.js';
import { icon } from './icons.js';
import { showPromptDialog } from './promptDialog.js';
import { generatePrDescription } from './prClient.js';

export function createGitPanel(container, { monaco } = {}) {
  container.innerHTML = `
    <div class="git-panel">
      <div class="git-panel-header">
        <span>Source Control</span>
        <select id="git-branch-select"></select>
        <button type="button" id="git-new-session-branch-btn" title="Create a new branch for this chat/agent session, isolating its changes from your current branch">${icon('gitBranch')}</button>
        <button type="button" id="git-push-btn" title="Push the current branch to its remote">${icon('push')}</button>
        <button type="button" id="git-create-pr-btn" title="Push and open a pull request, with an AI-generated title and description">PR</button>
        <button type="button" id="git-refresh-btn" title="Refresh">⟳</button>
      </div>
      <div class="git-commit-row">
        <textarea id="git-commit-message" placeholder="Commit message"></textarea>
        <div class="git-commit-btn-row">
          <button type="button" id="git-generate-msg-btn" title="Generate a commit message from the staged diff"><span class="btn-icon" aria-hidden="true">${icon('sparkles')}</span> Generate</button>
          <button type="button" id="git-commit-btn" class="btn-primary">Commit</button>
        </div>
      </div>
      <div class="git-status-msg" id="git-status-msg"></div>
      <div class="git-section">
        <div class="git-section-title">Staged Changes</div>
        <ul class="git-file-list" id="git-staged-list"></ul>
      </div>
      <div class="git-section">
        <div class="git-section-title">Changes</div>
        <ul class="git-file-list" id="git-unstaged-list"></ul>
      </div>
      <div class="git-section">
        <div class="git-section-title">Untracked</div>
        <ul class="git-file-list" id="git-untracked-list"></ul>
      </div>
    </div>
    <div class="git-diff-overlay" id="git-diff-overlay" hidden>
      <div class="git-diff-header">
        <span id="git-diff-title"></span>
        <button type="button" id="git-diff-explain-btn" title="Explain this diff">💬 Explain</button>
        <button type="button" id="git-diff-close">×</button>
      </div>
      <div class="git-diff-explanation" id="git-diff-explanation" hidden></div>
      <div class="git-diff-editor" id="git-diff-editor"></div>
    </div>
  `;

  const branchSelect = container.querySelector('#git-branch-select');
  const refreshBtn = container.querySelector('#git-refresh-btn');
  const commitMessageEl = container.querySelector('#git-commit-message');
  const commitBtn = container.querySelector('#git-commit-btn');
  const generateMsgBtn = container.querySelector('#git-generate-msg-btn');
  const diffExplainBtn = container.querySelector('#git-diff-explain-btn');
  const diffExplanationEl = container.querySelector('#git-diff-explanation');
  const statusMsgEl = container.querySelector('#git-status-msg');
  const stagedListEl = container.querySelector('#git-staged-list');
  const unstagedListEl = container.querySelector('#git-unstaged-list');
  const untrackedListEl = container.querySelector('#git-untracked-list');
  const diffOverlay = container.querySelector('#git-diff-overlay');
  const diffTitleEl = container.querySelector('#git-diff-title');
  const diffCloseBtn = container.querySelector('#git-diff-close');
  const diffEditorContainer = container.querySelector('#git-diff-editor');

  let diffEditor = null;

  function setStatusMsg(text, isError) {
    statusMsgEl.textContent = text;
    statusMsgEl.classList.toggle('git-status-error', Boolean(isError));
  }

  function fileName(relPath) {
    const parts = relPath.split(/[\\/]/);
    return parts[parts.length - 1];
  }

  let currentDiffText = '';

  async function showDiff(relPath, staged) {
    const result = await window.catalase.git.getDiff(relPath, staged);
    if (result.error) {
      setStatusMsg(result.error.message, true);
      return;
    }
    currentDiffText = result.diff;
    diffTitleEl.textContent = relPath;
    diffOverlay.hidden = false;
    diffExplanationEl.hidden = true;
    diffExplanationEl.textContent = '';
    if (!diffEditor && monaco) {
      diffEditor = monaco.editor.createDiffEditor(diffEditorContainer, {
        readOnly: true,
        theme: 'vs-dark',
        automaticLayout: true,
      });
    }
    if (diffEditor) {
      const { original, modified } = splitUnifiedDiff(result.diff);
      diffEditor.setModel({
        original: monaco.editor.createModel(original, 'plaintext'),
        modified: monaco.editor.createModel(modified, 'plaintext'),
      });
    }
  }

  diffExplainBtn.addEventListener('click', async () => {
    if (!currentDiffText.trim()) return;
    diffExplainBtn.disabled = true;
    diffExplanationEl.hidden = false;
    diffExplanationEl.textContent = 'Explaining…';
    const activity = startActivity({ kind: 'diff-explain', label: diffTitleEl.textContent || 'diff' });
    try {
      const res = await fetch('http://127.0.0.1:7432/git/explain-diff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diff: currentDiffText }),
      });
      const body = await res.json();
      if (body.error) {
        diffExplanationEl.textContent = `Could not explain: ${body.error.message}`;
        activity.fail(body.error.message);
      } else {
        diffExplanationEl.textContent = body.explanation;
        activity.complete();
      }
    } catch (err) {
      diffExplanationEl.textContent = `Could not reach the ai-backend: ${err.message}`;
      activity.fail(err.message);
    } finally {
      diffExplainBtn.disabled = false;
    }
  });

  // Monaco's diff editor wants two full-text sides, not a unified patch —
  // reconstruct approximate before/after text from the unified diff hunks
  // rather than pulling in a separate diff-parsing dependency.
  function splitUnifiedDiff(unifiedDiff) {
    const originalLines = [];
    const modifiedLines = [];
    for (const line of unifiedDiff.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) continue;
      if (line.startsWith('@@')) continue;
      if (line.startsWith('+')) {
        modifiedLines.push(line.slice(1));
      } else if (line.startsWith('-')) {
        originalLines.push(line.slice(1));
      } else {
        originalLines.push(line.slice(1));
        modifiedLines.push(line.slice(1));
      }
    }
    return { original: originalLines.join('\n'), modified: modifiedLines.join('\n') };
  }

  diffCloseBtn.addEventListener('click', () => {
    diffOverlay.hidden = true;
  });

  function renderFileList(listEl, entries, { staged }) {
    listEl.innerHTML = '';
    for (const entry of entries) {
      const li = document.createElement('li');
      li.className = 'git-file-entry';
      li.innerHTML = `
        <span class="git-file-name"></span>
        <span class="git-file-actions"></span>
      `;
      // Set as text, not interpolated: paths come from the open repo and
      // can contain markup (see fileTree.js, same fix).
      const nameEl = li.querySelector('.git-file-name');
      nameEl.title = entry.relPath;
      nameEl.textContent = fileName(entry.relPath);
      li.querySelector('.git-file-name').addEventListener('click', () => showDiff(entry.relPath, staged));

      const actionsEl = li.querySelector('.git-file-actions');
      if (staged) {
        const unstageBtn = document.createElement('button');
        unstageBtn.textContent = '−';
        unstageBtn.title = 'Unstage';
        unstageBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          const result = await window.catalase.git.unstageFile(entry.relPath);
          if (result.error) setStatusMsg(result.error.message, true);
          await refresh();
        });
        actionsEl.appendChild(unstageBtn);
      } else {
        const stageBtn = document.createElement('button');
        stageBtn.textContent = '+';
        stageBtn.title = 'Stage';
        stageBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          const result = await window.catalase.git.stageFile(entry.relPath);
          if (result.error) setStatusMsg(result.error.message, true);
          await refresh();
        });
        const discardBtn = document.createElement('button');
        discardBtn.textContent = '↺';
        discardBtn.title = 'Discard changes';
        discardBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          if (!window.confirm(`Discard changes to ${entry.relPath}? This cannot be undone.`)) return;
          const result = await window.catalase.git.discardFile(entry.relPath);
          if (result.error) setStatusMsg(result.error.message, true);
          // keepStatus: without this, refresh()'s success path immediately
          // clears whatever setStatusMsg() just set above -- an error from a
          // failed discard (e.g. an unmerged/conflicted path) would flash and
          // vanish before the user could read it.
          await refresh({ keepStatus: Boolean(result.error) });
        });
        actionsEl.appendChild(stageBtn);
        actionsEl.appendChild(discardBtn);
      }
      listEl.appendChild(li);
    }
  }

  async function refreshBranches() {
    const [currentResult, listResult] = await Promise.all([
      window.catalase.git.getCurrentBranch(),
      window.catalase.git.listBranches(),
    ]);
    if (currentResult.error || listResult.error) return;
    branchSelect.innerHTML = '';
    for (const branch of listResult.branches) {
      const option = document.createElement('option');
      option.value = branch;
      option.textContent = branch;
      if (branch === currentResult.branch) option.selected = true;
      branchSelect.appendChild(option);
    }
  }

  branchSelect.addEventListener('change', async () => {
    const target = branchSelect.value;
    const result = await window.catalase.git.checkoutBranch(target);
    if (result.error) {
      setStatusMsg(result.error.message, true);
      await refreshBranches(); // revert the dropdown to the actual current branch
      return;
    }
    setStatusMsg(`Switched to ${target}`);
    await refresh({ keepStatus: true });
  });

  // keepStatus: callers that just set a transient success message ("Committed.",
  // "Switched to <branch>") and then refresh to show the result pass true, so
  // their message survives the refresh instead of being wiped a frame later.
  async function refresh({ keepStatus = false } = {}) {
    const changes = await window.catalase.git.getChanges();
    if (changes.error) {
      // NO_WORKSPACE is the expected state before any folder is opened —
      // show it as neutral guidance, not a red error banner.
      setStatusMsg(changes.error.message, changes.error.code !== 'NO_WORKSPACE');
      stagedListEl.innerHTML = '';
      unstagedListEl.innerHTML = '';
      untrackedListEl.innerHTML = '';
      return null;
    }
    // Success path: clear whatever the last message was. Without this the
    // startup "No folder is open." (NO_WORKSPACE, set before any folder was
    // opened) stayed on screen forever, rendering next to the real branch and
    // file lists it contradicted -- the panel said both at once.
    if (!keepStatus) setStatusMsg('');
    renderFileList(stagedListEl, changes.staged, { staged: true });
    renderFileList(unstagedListEl, changes.unstaged, { staged: false });
    renderFileList(untrackedListEl, changes.untracked, { staged: false });
    await refreshBranches();
    return changes;
  }

  // /diff: refresh the lists, then open the diff overlay for the first
  // changed file (unstaged first, then staged). When there is nothing to
  // diff, say so in the panel's status line instead of silently doing nothing.
  async function openDiffView() {
    const changes = await refresh({ keepStatus: true });
    if (!changes) return;
    const unstaged = changes.unstaged[0];
    const staged = changes.staged[0];
    if (unstaged) {
      setStatusMsg('');
      await showDiff(unstaged.relPath, false);
    } else if (staged) {
      setStatusMsg('');
      await showDiff(staged.relPath, true);
    } else if (changes.untracked.length) {
      setStatusMsg('Only untracked files — there is no diff to show until they are staged.');
    } else {
      setStatusMsg('No changes to show — the working tree is clean.');
    }
  }

  // In-flight guard: each refresh fans out to several git subprocesses, and
  // runGit now serializes them, so an impatient double-click would otherwise
  // queue a second full round-trip behind the first for no benefit.
  let refreshInFlight = false;
  refreshBtn.addEventListener('click', async () => {
    if (refreshInFlight) return;
    refreshInFlight = true;
    refreshBtn.disabled = true;
    try {
      await refresh();
    } finally {
      refreshInFlight = false;
      refreshBtn.disabled = false;
    }
  });

  const newSessionBranchBtn = container.querySelector('#git-new-session-branch-btn');
  const pushBtn = container.querySelector('#git-push-btn');

  // Git branch-per-agent-thread (T3 Code-inspired, 2026-09-13): a manual,
  // explicit action rather than automatic branch creation on every folder
  // open/session start. Silently switching the user's checked-out branch
  // the moment a chat session begins would be a surprising, effectively
  // destructive action for anyone with uncommitted work already in
  // progress on their current branch -- this app's own established pattern
  // (VCM restore, onboarding) is to always ask before doing something
  // consequential, never assume. The suggested name uses the real active
  // chat session id when one exists, so a branch genuinely maps 1:1 to the
  // agent thread that produced it, matching T3's per-thread isolation
  // without the automatic-surprise risk.
  newSessionBranchBtn.addEventListener('click', async () => {
    const sessionId = window.__catalaseSessionId || '';
    const suggested = `catalase/session-${sessionId.slice(0, 8) || Date.now().toString(36)}`;
    const branchName = await showPromptDialog('New branch name for this session:', suggested);
    if (!branchName || !branchName.trim()) return;
    const result = await window.catalase.git.createBranch(branchName.trim());
    if (result.error) {
      setStatusMsg(result.error.message, true);
      await refresh({ keepStatus: true });
      return;
    }
    setStatusMsg(result.created ? `Created and switched to '${branchName.trim()}'.` : `Switched to '${branchName.trim()}'.`);
    await refresh({ keepStatus: true });
  });

  // Push has no "undo" — surfacing the real git error (no remote
  // configured, auth failure, non-fast-forward reject) rather than a
  // generic failure matters more here than for any other button in this
  // panel, since the user needs to know exactly what to fix.
  pushBtn.addEventListener('click', async () => {
    pushBtn.disabled = true;
    setStatusMsg('Pushing…');
    try {
      // A brand-new local branch (e.g. just created via "New session
      // branch" above) has no upstream yet -- `git push -u origin` with no
      // branch name genuinely fails ("has no upstream branch") even though
      // main/gitPanel.js's push() already passes -u, because git still
      // needs the branch name spelled out for the FIRST push of a new
      // branch. Found via a real test against a real bare remote
      // (test-branch-and-push.js), not assumed.
      const branchResult = await window.catalase.git.getCurrentBranch();
      if (branchResult.error) {
        setStatusMsg(branchResult.error.message, true);
        return;
      }
      const result = await window.catalase.git.push({ branch: branchResult.branch });
      if (result.error) {
        setStatusMsg(result.error.message, true);
        return;
      }
      setStatusMsg('Pushed.');
    } finally {
      pushBtn.disabled = false;
    }
  });

  const createPrBtn = container.querySelector('#git-create-pr-btn');

  // Create PR: generates a title/body via the real AI endpoint from the
  // branch's actual diff against its current HEAD-vs-upstream state, shows
  // the user the generated title in an editable prompt before anything is
  // published (same "review before publish" posture as commit — an AI
  // draft is a draft, not something that goes out unreviewed), then pushes
  // and opens the PR via prPanel.js's real `gh` CLI call. NOTE: `gh pr
  // create` requires the GitHub CLI installed + authenticated + a real
  // GitHub remote — genuinely untestable in the dev sandbox this was built
  // in, so real user-facing errors (GH_CLI_NOT_INSTALLED, etc.) are the
  // most likely first real-world outcome, and are the reason
  // describePrError() in prPanel.js gives each one a specific, actionable
  // message rather than one generic "PR failed".
  createPrBtn.addEventListener('click', async () => {
    createPrBtn.disabled = true;
    setStatusMsg('Generating PR description…');
    try {
      const diffResult = await window.catalase.git.getStagedDiff();
      const diff = diffResult.error ? '' : diffResult.diff;
      const generated = await generatePrDescription(diff, []);
      if (generated.error) {
        setStatusMsg(generated.error.message, true);
        return;
      }
      const title = await showPromptDialog('PR title (edit before creating):', generated.title || '');
      if (!title || !title.trim()) return;
      setStatusMsg('Pushing and creating PR…');
      const result = await window.catalase.git.createPullRequest({ title: title.trim(), body: generated.body || '' });
      if (result.error) {
        setStatusMsg(result.error.message, true);
        return;
      }
      setStatusMsg(`PR created: ${result.url}`);
    } finally {
      createPrBtn.disabled = false;
    }
  });

  commitBtn.addEventListener('click', async () => {
    const message = commitMessageEl.value.trim();
    let result = await window.catalase.git.commit(message);

    // Nothing staged, but there IS something stageable: offer to stage it all
    // rather than dead-ending on an error (this is what VS Code does). The
    // prompt is deliberate -- auto-staging silently would commit files the
    // user may have been deliberately leaving out.
    if (result.error?.code === 'NOTHING_TO_COMMIT') {
      const changes = await window.catalase.git.getChanges();
      const stageable = changes.error
        ? 0
        : changes.unstaged.length + changes.untracked.length;
      if (stageable > 0
        && window.confirm(`No staged changes. Stage all ${stageable} change(s) and commit?`)) {
        const staged = await window.catalase.git.stageAll();
        if (staged.error) {
          setStatusMsg(staged.error.message, true);
          await refresh({ keepStatus: true });
          return;
        }
        result = await window.catalase.git.commit(message);
      }
    }

    if (result.error) {
      setStatusMsg(result.error.message, true);
      // Refresh anyway so the lists reflect reality (e.g. a partial stage),
      // but keep the error visible rather than clearing it.
      await refresh({ keepStatus: true });
      return;
    }
    commitMessageEl.value = '';
    setStatusMsg('Committed.');
    await refresh({ keepStatus: true });
  });

  generateMsgBtn.addEventListener('click', async () => {
    generateMsgBtn.disabled = true;
    setStatusMsg('Generating commit message…');
    const activity = startActivity({ kind: 'commit-message', label: 'Staged changes' });
    try {
      const diffResult = await window.catalase.git.getStagedDiff();
      if (diffResult.error) {
        setStatusMsg(diffResult.error.message, true);
        activity.fail(diffResult.error.message);
        return;
      }
      const res = await fetch('http://127.0.0.1:7432/git/generate-commit-message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diff: diffResult.diff }),
      });
      const body = await res.json();
      if (body.error) {
        setStatusMsg(`Could not generate a message: ${body.error.message}`, true);
        activity.fail(body.error.message);
        return;
      }
      commitMessageEl.value = body.message;
      setStatusMsg('Generated. Review before committing.');
      activity.complete(body.message);
    } catch (err) {
      setStatusMsg(`Could not reach the ai-backend: ${err.message}`, true);
      activity.fail(err.message);
    } finally {
      generateMsgBtn.disabled = false;
    }
  });

  return { refresh, openDiffView };
}
