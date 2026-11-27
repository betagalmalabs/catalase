// Catalase — Marketplace panel, a top-level view (own toggle button + menu
// entry, not nested inside Settings) for browsing/installing local models.
// Moved out of settingsPanel.js so Marketplace has room to grow into a
// proper catalog UI (search, tag filters, "fits my system") instead of
// being one more collapsible section in a long Settings scroll list.
import { startActivity } from './activityLog.js';
import { OLLAMA_MODELS_CHANGED_EVENT } from './modelSelector.js';

// Module-level, not component-local: an in-flight install must survive the
// panel's own DOM being torn down and rebuilt (renderMarketplace() replaces
// bodyEl.innerHTML wholesale on every open/search/filter). Without this, an
// install's fetch stream kept running after its statusEl/button left the
// DOM — nothing held a reference to stop it, so it just kept updating the
// Activity Dashboard in the background with no way to cancel, which is
// exactly the "stuck at 43s / 4m58s with no cancel option" a user hit.
const activeInstalls = new Map(); // modelId -> { controller, activity }

// Install failures caused by a missing or stopped local runtime are the one
// class of error the user can always fix, and the backend already says how
// (and ships a download URL). The status span is a single line sized for
// "pulling — 43%", so a long remediation sentence rendered into it is
// truncated and its URL is inert text. Render the fix as its own wrapping
// block with a real control instead.
function renderRuntimeRemediation(statusEl, err) {
  const row = statusEl.parentElement;
  if (!row) return;
  row.querySelector('.marketplace-remediation')?.remove();
  const code = err.catalaseCode;
  if (!code) return;

  const box = document.createElement('div');
  box.className = 'marketplace-remediation';
  const text = document.createElement('span');
  text.className = 'marketplace-remediation-text';
  text.textContent = err.message;
  box.appendChild(text);

  if (code === 'ollama_not_installed' && err.catalaseDownloadUrl) {
    const link = document.createElement('a');
    link.className = 'marketplace-remediation-action';
    link.href = err.catalaseDownloadUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Download Ollama';
    box.appendChild(link);
  } else if (code === 'ollama_not_running') {
    // /ollama/start already exists and was unreachable from this panel.
    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.className = 'marketplace-remediation-action';
    startBtn.textContent = 'Start Ollama';
    startBtn.addEventListener('click', async () => {
      startBtn.disabled = true;
      startBtn.textContent = 'Starting…';
      try {
        const res = await fetch('http://127.0.0.1:7432/ollama/start', { method: 'POST' });
        const body = await res.json();
        if (body.started) {
          text.textContent = 'Ollama started. Click Install again.';
          startBtn.remove();
        } else {
          text.textContent = body.error || 'Could not start Ollama.';
          startBtn.disabled = false;
          startBtn.textContent = 'Start Ollama';
        }
      } catch {
        text.textContent = 'Could not reach the Catalase backend to start Ollama.';
        startBtn.disabled = false;
        startBtn.textContent = 'Start Ollama';
      }
    });
    box.appendChild(startBtn);
  } else if (code === 'llamacpp_not_set_up') {
    // No action button here: the backend's message already names the exact
    // Settings section to go to, and this panel has no handle on the
    // Settings view to open it with.
  } else {
    return; // not a runtime problem the user can act on from here
  }
  row.appendChild(box);
}

export function createMarketplacePanel(container) {
  container.innerHTML = `
    <div class="marketplace-panel" id="marketplace-panel" hidden>
      <div class="settings-header">
        <span>Marketplace — Model Catalog</span>
        <button type="button" id="marketplace-close">×</button>
      </div>
      <div class="settings-body" id="marketplace-body"></div>
    </div>
  `;

  const panelEl = container.querySelector('#marketplace-panel');
  const bodyEl = container.querySelector('#marketplace-body');
  const closeBtn = container.querySelector('#marketplace-close');

  let modelsCache = [];
  let searchTerm = '';
  let activeTag = null;
  let fitOnly = false;
  let showHidden = false;

  function filteredModels() {
    return modelsCache.filter((model) => {
      // The default view shows only non-hidden rows; "Show hidden (N)"
      // flips this to show ONLY the hidden ones (with an Unhide action),
      // rather than mixing hidden and visible rows together in one list --
      // a hidden row appearing indistinguishably alongside normal rows
      // would defeat the declutter purpose hiding exists for.
      if (showHidden) return Boolean(model.hidden);
      if (model.hidden) return false;
      if (fitOnly && model.fit !== 'preferred' && model.fit !== 'will_run_slower') return false;
      if (activeTag && !(model.tags || []).includes(activeTag)) return false;
      if (searchTerm) {
        const haystack = `${model.name} ${model.description} ${(model.tags || []).join(' ')}`.toLowerCase();
        if (!haystack.includes(searchTerm.toLowerCase())) return false;
      }
      return true;
    });
  }

  function renderControls() {
    const allTags = [...new Set(modelsCache.flatMap((m) => m.tags || []))].sort();
    const controls = document.createElement('div');
    controls.className = 'marketplace-controls';
    controls.innerHTML = `
      <div class="marketplace-controls-top-row">
        <input type="text" id="marketplace-search" placeholder="Search models…" value="${searchTerm}" style="flex:1" />
        <button type="button" id="marketplace-refresh-btn" title="Fetch fresh model listings from HuggingFace">Refresh catalog</button>
        <button type="button" id="marketplace-add-custom-btn" title="Add a model by its exact Ollama tag">+ Add custom model</button>
      </div>
      <div class="settings-row-status" id="marketplace-refresh-status"></div>
      <div class="marketplace-add-custom-form" id="marketplace-add-custom-form" hidden>
        <input type="text" id="marketplace-custom-tag" placeholder="Exact Ollama tag, e.g. llama3.1:8b — must already exist in Ollama's library" style="flex:2" />
        <input type="text" id="marketplace-custom-name" placeholder="Display name (optional)" style="flex:1" />
        <button type="button" id="marketplace-custom-submit-btn" class="btn-primary">Add</button>
        <button type="button" id="marketplace-custom-cancel-btn">Cancel</button>
      </div>
      <label class="marketplace-fit-toggle">
        <input type="checkbox" id="marketplace-fit-only" ${fitOnly ? 'checked' : ''} />
        Show only models that fit my system
      </label>
      <button type="button" id="marketplace-show-hidden-btn" class="marketplace-show-hidden-toggle">
        ${showHidden ? '← Back to catalog' : `Show hidden (${modelsCache.filter((m) => m.hidden).length})`}
      </button>
      <div class="marketplace-tag-chips">
        <button type="button" class="marketplace-tag-chip ${activeTag === null ? 'active' : ''}" data-tag="">All</button>
        ${allTags.map((tag) => `<button type="button" class="marketplace-tag-chip ${activeTag === tag ? 'active' : ''}" data-tag="${tag}">${tag}</button>`).join('')}
      </div>
    `;
    bodyEl.appendChild(controls);

    controls.querySelector('#marketplace-search').addEventListener('input', (e) => {
      searchTerm = e.target.value;
      renderList();
    });
    controls.querySelector('#marketplace-fit-only').addEventListener('change', (e) => {
      fitOnly = e.target.checked;
      renderList();
    });
    controls.querySelectorAll('.marketplace-tag-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        activeTag = chip.dataset.tag || null;
        // renderList() alone updates the filtered results but never
        // touched the chips' own DOM, so the highlight froze at whatever
        // renderControls() last rendered — filtering worked, the active
        // chip just never visually moved off the first one clicked.
        controls.querySelectorAll('.marketplace-tag-chip').forEach((c) => {
          c.classList.toggle('active', c.dataset.tag === (chip.dataset.tag || ''));
        });
        renderList();
      });
    });

    // Manual on-demand refresh (the concrete gap a real Playwright
    // validation this session confirmed: zero refresh control existed
    // anywhere in this panel). Backs onto the same periodic-refresh logic
    // the backend runs on its own 24h schedule -- this just triggers it
    // immediately and re-renders once the new cache is written.
    const refreshBtn = controls.querySelector('#marketplace-refresh-btn');
    const refreshStatusEl = controls.querySelector('#marketplace-refresh-status');
    refreshBtn.addEventListener('click', async () => {
      refreshBtn.disabled = true;
      refreshStatusEl.textContent = 'fetching fresh listings from HuggingFace — this can take a few seconds…';
      let resultText;
      try {
        const res = await fetch('http://127.0.0.1:7432/marketplace/refresh', { method: 'POST' });
        const result = await res.json();
        resultText = result.ok
          ? `catalog refreshed — ${result.discovered_count} discovered model(s)`
          : 'refresh failed';
      } catch (err) {
        resultText = `could not reach the backend: ${err.message}`;
      }
      // Real bug found via Playwright validation: renderMarketplace()
      // below replaces this whole controls block's DOM (bodyEl.innerHTML =
      // '') to reload the model list -- calling it immediately after
      // setting resultText destroyed refreshStatusEl before the browser
      // ever painted the success/failure message, so it was invisible for
      // literally zero frames. renderMarketplace() must run first (to get
      // the fresh model list), THEN the result text is written into the
      // freshly-rendered status element, which survives on screen.
      await renderMarketplace();
      const freshStatusEl = bodyEl.querySelector('#marketplace-refresh-status');
      if (freshStatusEl) freshStatusEl.textContent = resultText;
    });

    // Add custom model: a small inline form (not a separate dialog/panel)
    // toggled by its own button, next to Refresh catalog per the plan's
    // recommendation to keep catalog editing inside the Marketplace panel
    // itself rather than duplicating it in Settings.
    const addCustomBtn = controls.querySelector('#marketplace-add-custom-btn');
    const addCustomForm = controls.querySelector('#marketplace-add-custom-form');
    const customTagInput = controls.querySelector('#marketplace-custom-tag');
    const customNameInput = controls.querySelector('#marketplace-custom-name');
    addCustomBtn.addEventListener('click', () => {
      addCustomForm.hidden = !addCustomForm.hidden;
      if (!addCustomForm.hidden) customTagInput.focus();
    });
    controls.querySelector('#marketplace-custom-cancel-btn').addEventListener('click', () => {
      addCustomForm.hidden = true;
      customTagInput.value = '';
      customNameInput.value = '';
    });
    controls.querySelector('#marketplace-custom-submit-btn').addEventListener('click', async () => {
      const ollamaTag = customTagInput.value.trim();
      if (!ollamaTag) return;
      try {
        const res = await fetch('http://127.0.0.1:7432/marketplace/custom', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ollama_tag: ollamaTag, name: customNameInput.value.trim() || undefined }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.detail || `add failed (${res.status})`);
        }
        await renderMarketplace();
      } catch (err) {
        refreshStatusEl.textContent = `could not add custom model: ${err.message}`;
      }
    });

    // Show hidden (N): flips the default view to show ONLY hidden rows,
    // each with an Unhide action instead of Install/Delete -- kept entirely
    // within this panel (no separate settings sub-screen) per the plan's
    // recommendation.
    controls.querySelector('#marketplace-show-hidden-btn').addEventListener('click', () => {
      showHidden = !showHidden;
      renderControls_replaceAndRenderList();
    });
  }

  // Re-renders both the controls (so the toggle's own label/count and the
  // fit/tag filters reflect showHidden's new state) and the list -- a plain
  // renderList() alone would leave the toggle button's own label stale.
  function renderControls_replaceAndRenderList() {
    const existingControls = bodyEl.querySelector('.marketplace-controls');
    if (existingControls) existingControls.remove();
    renderControls();
    renderList();
  }

  function renderList() {
    const existingList = bodyEl.querySelector('#marketplace-list');
    if (existingList) existingList.remove();

    const models = filteredModels();
    const listEl = document.createElement('div');
    listEl.id = 'marketplace-list';
    bodyEl.appendChild(listEl);

    if (models.length === 0) {
      listEl.innerHTML = `<div class="settings-row-status">No models match the current search/filter.</div>`;
      return;
    }

    const ul = document.createElement('ul');
    ul.className = 'ollama-model-list';
    for (const model of models) {
      const li = document.createElement('li');
      li.className = 'marketplace-model-row';
      const fitLabel = { preferred: 'Preferred', will_run_slower: 'Will run, slower', not_recommended: 'Not recommended', unknown: 'Unknown fit' }[model.fit] || model.fit;
      const isInstalling = activeInstalls.has(model.id);
      // Discovered (HuggingFace) entries have no ollama_tag -- they're not
      // installable via the existing Ollama-pull flow (that's what
      // /marketplace/models/{id}/install resolves internally), so the
      // Install button becomes an informational "View on HuggingFace" link
      // instead of a disabled dead button. A curated/Ollama-sourced entry
      // keeps the normal Install/Installed/Cancel flow, unchanged.
      const isInstallable = Boolean(model.ollama_tag);
      // Total RAM below the model's minimum: it would download but never
      // load, so Install is blocked outright (the backend enforces the same
      // rule, so this is not just cosmetic).
      const ramBlocked = model.fit === 'not_recommended' && !model.installed;
      const sourceBadge = model.source && model.source !== 'curated'
        ? `<span class="marketplace-source-badge marketplace-source-${model.source}" title="${model.verified ? 'From a reputable source' : 'Not yet verified as reputable'}">${model.source}${model.verified ? '' : ' (unverified)'}</span>`
        : '';
      const quantBadge = model.recommended_quant_match
        ? `<span class="marketplace-quant-badge" title="This model's quantization matches what your hardware needs">✓ recommended quant</span>`
        : '';
      // Dedup is intentionally name-blind: two different repos of the same
      // base model (e.g. hf:unsloth/Qwen3.8-27B-GGUF vs
      // hf:lmstudio-community/Qwen3.8-27B-GGUF) both stay in the catalog
      // rather than one hiding the other. But model.name alone is identical
      // for both, and until now the publisher only ever reached the screen
      // via a hover tooltip or the "View on HuggingFace" link's href --
      // nothing a user scanning the list by eye could use to tell two
      // same-named rows apart. The publisher is already present in
      // model.id (the segment right after the source prefix), so surface it
      // inline instead of making the user hover or click through to find it.
      const publisherMatch = /^[a-z]+:([^/]+)\//.exec(model.id || '');
      const publisherBadge = publisherMatch
        ? `<span class="marketplace-publisher-badge" title="Published by ${publisherMatch[1]}">${publisherMatch[1]}</span>`
        : '';
      li.innerHTML = `
        <span class="marketplace-model-name" title="${model.description}">${model.name}</span>
        ${publisherBadge}
        ${sourceBadge}
        ${quantBadge}
        <span class="marketplace-fit-badge marketplace-fit-${model.fit}" title="${model.fit_reason}">${fitLabel}</span>
        <span class="marketplace-model-size">${model.size_gb > 0 ? model.size_gb + 'GB' : ''}</span>
        ${isInstallable
          ? `<button type="button" class="marketplace-install-btn" data-model-id="${model.id}" ${model.installed || isInstalling || ramBlocked ? 'disabled' : ''} ${ramBlocked ? `title="${String(model.fit_reason || '').replace(/"/g, '&quot;')}"` : ''}>${model.installed ? 'Installed' : ramBlocked ? 'Not enough RAM' : 'Install'}</button>
             <button type="button" class="marketplace-cancel-btn${isInstalling ? '' : ' marketplace-cancel-btn-inert'}" data-model-id="${model.id}">Cancel</button>`
          : `<a class="marketplace-external-link" href="https://huggingface.co/${model.id.replace(/^hf:/, '')}" target="_blank" rel="noopener noreferrer">View on HuggingFace</a>`}
        ${model.installed
          ? `<button type="button" class="marketplace-delete-btn" data-model-id="${model.id}" data-ollama-tag="${model.ollama_tag || ''}" title="Remove this model from disk">Delete</button>`
          : ''}
        ${model.source === 'custom'
          ? `<button type="button" class="marketplace-remove-custom-btn" data-model-id="${model.id}" title="Remove this custom entry from the catalog">Remove</button>`
          : ''}
        ${model.hidden
          ? `<button type="button" class="marketplace-unhide-btn" data-model-id="${model.id}" title="Show this entry in the catalog again">Unhide</button>`
          : `<button type="button" class="marketplace-hide-btn" data-model-id="${model.id}" title="Hide this entry from the catalog view">Hide</button>`}
        <span class="settings-row-status marketplace-install-status" data-model-id="${model.id}"></span>
      `;
      ul.appendChild(li);
    }
    listEl.appendChild(ul);

    // Re-attach to any install already in flight (module-level, survives
    // this row having just been rebuilt) so its progress keeps rendering
    // into the new DOM instead of updating a detached statusEl nobody sees.
    for (const [modelId, running] of activeInstalls) {
      const statusEl = listEl.querySelector(`.marketplace-install-status[data-model-id="${modelId}"]`);
      if (statusEl) statusEl.textContent = running.lastStatusText || 'installing…';
    }

    listEl.querySelectorAll('.marketplace-cancel-btn').forEach((cancelBtn) => {
      cancelBtn.addEventListener('click', () => {
        const modelId = cancelBtn.dataset.modelId;
        const running = activeInstalls.get(modelId);
        if (!running) return;
        // Ollama has no dedicated cancel endpoint — the documented way to
        // stop a pull is to close the client connection, which the daemon
        // detects and aborts server-side (see ollama_client.py's
        // pull_model). Aborting the fetch here is that close.
        running.controller.abort();
      });
    });

    listEl.querySelectorAll('.marketplace-delete-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const modelId = btn.dataset.modelId;
        const ollamaTag = btn.dataset.ollamaTag;
        if (!ollamaTag) return;
        const statusEl = listEl.querySelector(`.marketplace-install-status[data-model-id="${modelId}"]`);
        if (!window.confirm(`Delete "${ollamaTag}" from disk? This cannot be undone.`)) return;
        btn.disabled = true;
        if (statusEl) statusEl.textContent = 'deleting…';
        try {
          const res = await fetch(
            `http://127.0.0.1:7432/marketplace/models/installed?ollama_tag=${encodeURIComponent(ollamaTag)}`,
            { method: 'DELETE' }
          );
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.detail || `delete failed (${res.status})`);
          }
          if (statusEl) statusEl.textContent = 'deleted';
          window.dispatchEvent(new Event(OLLAMA_MODELS_CHANGED_EVENT));
          await renderMarketplace();
        } catch (err) {
          if (statusEl) statusEl.textContent = `error: ${err.message}`;
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('.marketplace-remove-custom-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const modelId = btn.dataset.modelId;
        if (!window.confirm('Remove this custom catalog entry? (This does not uninstall the model if already pulled.)')) return;
        btn.disabled = true;
        try {
          await fetch(`http://127.0.0.1:7432/marketplace/custom/${encodeURIComponent(modelId)}`, { method: 'DELETE' });
          await renderMarketplace();
        } catch (err) {
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('.marketplace-hide-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const modelId = btn.dataset.modelId;
        // Requires a confirm before hiding (mitigates the "oops, hid the
        // one curated entry I meant to install" risk the plan flagged --
        // hiding ANY entry, including curated ones, is deliberately allowed
        // for full declutter power, so this confirm is the cheap guard
        // against an accidental one-click hide of something hand-vetted).
        if (!window.confirm('Hide this entry from the Marketplace catalog? You can unhide it later via "Show hidden".')) return;
        btn.disabled = true;
        try {
          await fetch(`http://127.0.0.1:7432/marketplace/hide/${encodeURIComponent(modelId)}`, { method: 'POST' });
          await renderMarketplace();
        } catch (err) {
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('.marketplace-unhide-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const modelId = btn.dataset.modelId;
        btn.disabled = true;
        try {
          await fetch(`http://127.0.0.1:7432/marketplace/unhide/${encodeURIComponent(modelId)}`, { method: 'POST' });
          await renderMarketplace();
        } catch (err) {
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('.marketplace-install-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        // Install sits immediately next to Cancel with no gap; the instant
        // Cancel hides itself (on its own click handler, synchronously),
        // the row reflows and Install's on-screen position shifts left
        // into where Cancel just was. A click dispatched with Playwright's
        // force:true bypasses both the native disabled-button block and
        // Playwright's own "is this obscured/moving" actionability check,
        // so a rapid double-click landing right as that reflow happens can
        // have its second half register on Install instead of Cancel --
        // confirmed via direct reproduction, not assumed. The disabled
        // check here is real defense, not just a race-guard comment: a
        // disabled button should never run its handler regardless of how
        // the click was dispatched.
        if (btn.disabled) return;
        const modelId = btn.dataset.modelId;
        if (activeInstalls.has(modelId)) return; // already running, guards a double-click race
        const statusEl = listEl.querySelector(`.marketplace-install-status[data-model-id="${modelId}"]`);
        const cancelBtn = listEl.querySelector(`.marketplace-cancel-btn[data-model-id="${modelId}"]`);
        btn.disabled = true;
        if (cancelBtn) cancelBtn.classList.remove('marketplace-cancel-btn-inert');
        statusEl.textContent = 'starting…';

        const controller = new AbortController();
        const activity = startActivity({ kind: 'marketplace-install', label: modelId });
        const running = { controller, activity, lastStatusText: 'starting…' };
        activeInstalls.set(modelId, running);

        let onAbort = null;
        try {
          const installRes = await fetch(
            `http://127.0.0.1:7432/marketplace/models/${encodeURIComponent(modelId)}/install`,
            { signal: controller.signal }
          );
          const reader = installRes.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          // Aborting the controller only guarantees cancellation of the
          // fetch() itself; once body.getReader() has already handed out a
          // reader, a PENDING reader.read() can keep waiting on chunks the
          // server is still writing (e.g. a setInterval-based progress
          // stream) instead of rejecting immediately. Cancel the reader the
          // moment abort() fires, regardless of where the read loop
          // currently is -- confirmed live: without this, clicking Cancel
          // mid-download left the status stuck on a stale "downloading —
          // N%" and the Install button disabled, because nothing ever
          // woke the pending read up to notice the user had cancelled.
          onAbort = () => { reader.cancel().catch(() => {}); };
          controller.signal.addEventListener('abort', onAbort);
          // Track the LAST status message we saw from Ollama. A healthy
          // pull ends on `status: "success"`; anything else (a mid-pull
          // chunk, a verify step, an idle "pulling <digest>" at N% < 100)
          // means the stream closed early and we must NOT claim the model
          // is installed — Ollama hasn't written the manifest yet, the
          // model won't appear in `ollama list`, and the chat picker will
          // silently fall back to Qwen the next time the user tries it
          // (symptom reported live 2026-11-12: marketplace said "done /
          // Installed" for gemma4:e4b after only 7% of the 5.5 GB pull,
          // model never actually usable).
          let lastProgress = null;
          let sawSuccess = false;
          // The backend now ends a failed/refused/stalled install with an
          // explicit error event (disk full, not enough RAM, no progress for
          // 2 min, Ollama down). Remember it so the generic "did not finish"
          // fallback below never replaces the real reason.
          let reportedError = null;
          let reportedCode = null;
          let reportedDownloadUrl = null;
          while (true) {
            const { done, value } = await reader.read();
            // reader.cancel() (triggered by onAbort above) resolves the
            // pending read with done:true rather than rejecting it, so a
            // cancelled stream looks identical to a cleanly finished one
            // unless the abort flag is checked explicitly here too.
            if (controller.signal.aborted) throw new DOMException('aborted by user', 'AbortError');
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
              if (!line.trim()) continue;
              const progress = JSON.parse(line);
              lastProgress = progress;
              if (progress.status === 'success') sawSuccess = true;
              if (progress.error) {
                reportedError = progress.error;
                // The backend already explains how to fix a missing/stopped
                // runtime and ships a download URL with it; keep those
                // structured fields so the catch block can render a real
                // affordance instead of flattening the whole sentence into
                // a one-line status span sized for "pulling — 43%".
                reportedCode = progress.code || null;
                reportedDownloadUrl = progress.download_url || null;
                running.lastStatusText = `error: ${progress.error}`;
                statusEl.textContent = running.lastStatusText;
                activity.fail(progress.error);
              } else if (progress.total && progress.completed) {
                const pct = Math.round((progress.completed / progress.total) * 100);
                running.lastStatusText = `${progress.status} — ${pct}%`;
                statusEl.textContent = running.lastStatusText;
                activity.update(progress.status, pct);
              } else {
                // A `warning` event (e.g. low free RAM) carries its text in `message`.
                running.lastStatusText = progress.status === 'warning' ? `warning: ${progress.message || ''}` : (progress.status || '');
                statusEl.textContent = running.lastStatusText;
                activity.update(running.lastStatusText);
              }
            }
          }
          // A connection that drops/truncates mid-line leaves unterminated
          // bytes sitting in `buffer` forever (split('\n') never emits a
          // final line without a trailing '\n', so the for-loop above never
          // sees it). Previously that leftover was silently discarded and
          // the stream ending was treated as a clean success -- surface it
          // as an error instead of reporting "done"/"Installed" for a
          // download that never actually finished.
          if (buffer.trim()) {
            throw new Error(`incomplete response from backend: ${buffer.trim().slice(0, 200)}`);
          }
          // Hard-require the terminal "success" event. If Ollama closed
          // the stream for any other reason (network blip, backend
          // reconnect, httpx read-ahead buffer hitting EOF while a pull
          // is still unfolding server-side), surface it as a failed
          // install instead of a false-positive — the model is NOT in
          // `ollama list`, and claiming "Installed" misleads the user
          // into picking an unusable row that silently falls back to the
          // default local model on next chat.
          if (!sawSuccess && reportedError) {
            const runtimeErr = new Error(reportedError);
            runtimeErr.catalaseCode = reportedCode;
            runtimeErr.catalaseDownloadUrl = reportedDownloadUrl;
            throw runtimeErr;
          }
          if (!sawSuccess) {
            const where = lastProgress
              ? `${lastProgress.status || 'unknown'}${lastProgress.total && lastProgress.completed ? ` — ${Math.round((lastProgress.completed / lastProgress.total) * 100)}%` : ''}`
              : 'no progress received';
            throw new Error(`install did not finish — Ollama stream ended at "${where}" without a success event. Click Install again to resume.`);
          }
          statusEl.textContent = 'done';
          btn.textContent = 'Installed';
          if (cancelBtn) cancelBtn.classList.add('marketplace-cancel-btn-inert');
          activity.complete();
          // Tell the model selector(s) a new Ollama model exists so it
          // shows up immediately, not just after an app restart.
          window.dispatchEvent(new Event(OLLAMA_MODELS_CHANGED_EVENT));
        } catch (err) {
          if (err.name === 'AbortError') {
            statusEl.textContent = 'cancelled';
            activity.fail('cancelled by user');
          } else {
            statusEl.textContent = `error: ${err.message}`;
            activity.fail(err.message);
            renderRuntimeRemediation(statusEl, err);
          }
          btn.disabled = false;
          if (cancelBtn) cancelBtn.classList.add('marketplace-cancel-btn-inert');
        } finally {
          if (onAbort) controller.signal.removeEventListener('abort', onAbort);
          activeInstalls.delete(modelId);
        }
      });
    });
  }

  async function renderMarketplace() {
    bodyEl.innerHTML = `<div class="settings-row-status">loading catalog…</div>`;
    try {
      // Always fetches WITH hidden entries included -- filteredModels()
      // above is what actually hides them from the default view. Fetching
      // everything up front means toggling "Show hidden" is instant (no
      // second round-trip) and the hidden-count badge is always accurate.
      const res = await fetch('http://127.0.0.1:7432/marketplace/models?include_hidden=true');
      const data = await res.json();
      modelsCache = data.models || [];
      bodyEl.innerHTML = '';
      renderControls();
      renderList();
    } catch {
      bodyEl.innerHTML = `<div class="settings-row-status">not reachable — is the ai-backend running?</div>`;
    }
  }

  closeBtn.addEventListener('click', () => {
    panelEl.hidden = true;
  });

  // #marketplace-overlay (container) is the fixed, full-viewport backdrop;
  // .marketplace-panel is the actual centered box inside it. A click that
  // lands on the backdrop itself (not the panel box or anything in it)
  // means the user clicked outside the panel content -- close it, same
  // convention as fileTree.js's outside-click-closes-menu handling.
  container.addEventListener('click', (e) => {
    if (e.target === container) panelEl.hidden = true;
  });

  return {
    open: async () => {
      panelEl.hidden = false;
      await renderMarketplace();
    },
    close: () => {
      panelEl.hidden = true;
    },
    toggle: async () => {
      if (panelEl.hidden) {
        panelEl.hidden = false;
        await renderMarketplace();
      } else {
        panelEl.hidden = true;
      }
    },
  };
}
