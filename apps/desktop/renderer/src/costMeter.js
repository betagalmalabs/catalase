// Catalase — Cost Meter (spec UX-04: cost must always be visible, never a
// surprise). A small always-on-screen readout, not tucked inside the chat
// panel where it could scroll out of view. Session-scoped: resets when the
// app restarts, since the backend's CostTracker is per-WebSocket-connection
// (see main.py::ws_root) — persisting across restarts needs pmp_store.py's
// sessions.db, a separate still-open TODO item.
const DEFAULT_BUDGET_CAP = 5.0;

export function createCostMeter(container) {
  container.innerHTML = `
    <div class="cost-meter" id="cost-meter" title="Session cost (resets on app restart)">
      <span class="cost-meter-amount" id="cost-meter-amount">$0.0000</span>
      <span class="cost-meter-sep">/</span>
      <input type="text" class="cost-meter-cap-input" id="cost-meter-cap-input" value="${DEFAULT_BUDGET_CAP.toFixed(2)}" />
      <span class="context-usage-meter" id="context-usage-meter" hidden></span>
    </div>
  `;

  const rootEl = container.querySelector('#cost-meter');
  const amountEl = container.querySelector('#cost-meter-amount');
  const capInputEl = container.querySelector('#cost-meter-cap-input');
  const contextUsageEl = container.querySelector('#context-usage-meter');

  let cumulativeCost = 0;
  let budgetCap = DEFAULT_BUDGET_CAP;
  let alertShown = false;

  function render() {
    amountEl.textContent = `$${cumulativeCost.toFixed(4)}`;
    rootEl.classList.toggle('cost-meter-warning', budgetCap > 0 && cumulativeCost >= budgetCap * 0.8 && cumulativeCost < budgetCap);
    rootEl.classList.toggle('cost-meter-capped', budgetCap > 0 && cumulativeCost >= budgetCap);
  }

  capInputEl.addEventListener('change', () => {
    const parsed = parseFloat(capInputEl.value);
    if (!Number.isNaN(parsed) && parsed > 0) {
      budgetCap = parsed;
      alertShown = false;
      render();
    } else {
      capInputEl.value = budgetCap.toFixed(2);
    }
  });

  function updateFromCumulativeCost(cost) {
    cumulativeCost = cost;
    render();
  }

  function handleBudgetAlert({ level, message }) {
    if (alertShown && level === 'warning') return; // one 80% alert per session, not per token
    if (level === 'warning') alertShown = true;
    // Minimal for now, matches the rest of the app's current error-surface
    // maturity (chatPanel.js's inline error text, main.js's window.alert
    // for file errors) — a proper toast/notification component is a
    // tracked follow-up (TODO.md "Error Handling" section), not unique to
    // the cost meter.
    window.alert(message);
  }

  function getBudgetCap() {
    return budgetCap;
  }

  function setBudgetCap(newCap) {
    if (typeof newCap !== 'number' || Number.isNaN(newCap) || newCap <= 0) return;
    budgetCap = newCap;
    capInputEl.value = newCap.toFixed(2);
    alertShown = false;
    render();
  }

  function reset() {
    cumulativeCost = 0;
    alertShown = false;
    render();
  }

  // Context-window usage indicator (Claude Code VS Code extension parity
  // gap: the prompt box shows how full the context window is, and prompts
  // /compact). Catalase's sliding-window truncation (main.py's
  // CHAT_HISTORY_TURNS) happened silently with no visibility at all.
  // Backend sends this on every "done" message now (cost_tracker.py's
  // context_usage()); best-effort display, hidden until the first real
  // reading arrives rather than showing a misleading 0% before any turn.
  function updateContextUsage(usage) {
    if (!usage) return;
    contextUsageEl.hidden = false;
    const pct = Math.round(usage.fraction * 100);
    contextUsageEl.textContent = `ctx ${pct}%`;
    contextUsageEl.title = `Context window: ~${usage.used_tokens.toLocaleString()} / ${usage.window_tokens.toLocaleString()} tokens used this turn`;
    contextUsageEl.classList.toggle('context-usage-high', usage.fraction >= 0.8);
  }

  render();

  return { updateFromCumulativeCost, handleBudgetAlert, getBudgetCap, setBudgetCap, reset, updateContextUsage };
}
