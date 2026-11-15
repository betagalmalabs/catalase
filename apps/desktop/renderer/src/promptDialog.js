// Catalase — in-app replacement for window.prompt().
//
// Electron's renderer does not implement window.prompt() at all — calling
// it throws "prompt() is and will not be supported" (a documented Electron
// limitation, not a bug in this app). sessionHistoryPanel.js's rename
// feature called it directly, so double-clicking a conversation title to
// rename it threw immediately and did nothing, with no visible error —
// found via an exhaustive UI sweep that traced why the rename dialog never
// appeared (2026-09-11). window.confirm()/window.alert() are unaffected —
// only prompt() (a text-input dialog) has no native implementation.
//
// This renders a small modal with the same call shape as window.prompt()
// (returns the entered string, or null on cancel/Escape) via a Promise.
let hostEl = null;
function ensureHost() {
  if (hostEl && document.body.contains(hostEl)) return hostEl;
  hostEl = document.createElement('div');
  hostEl.id = 'catalase-prompt-host';
  document.body.appendChild(hostEl);
  return hostEl;
}

export function showPromptDialog(message, defaultValue = '') {
  return new Promise((resolve) => {
    const host = ensureHost();
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:10000;background:var(--overlay-scrim);display:flex;align-items:center;justify-content:center;font:13px/1.4 var(--font-ui);';
    const box = document.createElement('div');
    box.style.cssText = 'background:var(--bg-raised);border:1px solid var(--border-strong);border-radius:var(--radius-lg);padding:16px;min-width:320px;max-width:420px;box-shadow:0 8px 24px var(--shadow);';
    const label = document.createElement('div');
    label.textContent = message;
    label.style.cssText = 'color:var(--text);margin-bottom:10px;';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = defaultValue;
    input.style.cssText = 'width:100%;box-sizing:border-box;padding:6px 8px;background:var(--bg-input);color:var(--text);border:1px solid var(--border-strong);border-radius:var(--radius-sm);font-size:13px;';
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:12px;';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.cssText = 'padding:5px 12px;background:transparent;color:var(--text);border:1px solid var(--border-strong);border-radius:var(--radius-sm);cursor:pointer;';
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.textContent = 'OK';
    okBtn.className = 'btn-primary';
    okBtn.style.cssText = 'padding:5px 12px;';

    function close(result) {
      overlay.remove();
      resolve(result);
    }
    cancelBtn.addEventListener('click', () => close(null));
    okBtn.addEventListener('click', () => close(input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); close(input.value); }
      if (e.key === 'Escape') { e.preventDefault(); close(null); }
    });
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(null); });

    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(okBtn);
    box.appendChild(label);
    box.appendChild(input);
    box.appendChild(btnRow);
    overlay.appendChild(box);
    host.appendChild(overlay);
    input.focus();
    input.select();
  });
}
