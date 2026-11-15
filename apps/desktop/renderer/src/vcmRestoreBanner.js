// Catalase — VCM session-restore banner (spec UX-08: non-blocking,
// dismissible in one click, never auto-runs without consent). Shown when
// a folder is opened and a prior VCM snapshot exists for it — offers to
// inject the snapshot's summary/decisions into the next chat message, but
// never does so without the user clicking "Resume".
import { getVcmRestorePrompt } from './vcmClient.js';

export function createVcmRestoreBanner(container, { onResume } = {}) {
  container.innerHTML = `
    <div class="vcm-restore-banner" id="vcm-restore-banner" hidden>
      <span id="vcm-restore-text"></span>
      <button type="button" id="vcm-restore-resume-btn">Resume</button>
      <button type="button" id="vcm-restore-dismiss-btn">Dismiss</button>
    </div>
  `;
  const bannerEl = container.querySelector('#vcm-restore-banner');
  const textEl = container.querySelector('#vcm-restore-text');
  const resumeBtn = container.querySelector('#vcm-restore-resume-btn');
  const dismissBtn = container.querySelector('#vcm-restore-dismiss-btn');

  let currentRestoreData = null;

  dismissBtn.addEventListener('click', () => {
    bannerEl.hidden = true;
  });

  resumeBtn.addEventListener('click', () => {
    bannerEl.hidden = true;
    if (currentRestoreData) {
      onResume && onResume(currentRestoreData);
    }
  });

  // Checks for a snapshot from today only — an older snapshot is stale
  // enough that silently offering to "resume" from it would be more
  // confusing than helpful; the user can always take a fresh one.
  async function checkForRestorableSnapshot(root) {
    const today = new Date();
    const dateStr = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const result = await getVcmRestorePrompt(root, dateStr);
    if (result.error) {
      bannerEl.hidden = true;
      return;
    }
    currentRestoreData = result;
    textEl.textContent = `A project snapshot from today is available (experimental). ${result.summary.slice(0, 100)}${result.summary.length > 100 ? '…' : ''}`;
    bannerEl.hidden = false;
  }

  return { checkForRestorableSnapshot };
}
