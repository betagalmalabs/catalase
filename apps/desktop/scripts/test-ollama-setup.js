// Unit tests for renderer/src/ollamaSetupLogic.js (first-run Ollama states,
// pull-event interpretation, custom aggregator model ids, picker search).
// The module is ESM with no imports; load it through a data: URL so it runs
// under plain node without a bundler or a package "type" change.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'ollamaSetupLogic.js'), 'utf8');
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

(async () => {
  const L = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));

  test('backend unreachable is a soft "checking" state with a re-check action', () => {
    const v = L.stateView(null);
    assert.equal(v.state, 'backend_unreachable');
    assert.deepEqual(v.actions, ['recheck']);
  });
  test('not installed offers download + cloud alternative', () => {
    const v = L.stateView({ state: 'not_installed' });
    assert.equal(v.tone, 'warn');
    assert.ok(v.actions.includes('download') && v.actions.includes('cloud'));
    assert.ok(!v.actions.includes('install'));
  });
  test('installed but stopped offers Start', () => {
    assert.ok(L.stateView({ state: 'not_running' }).actions.includes('start'));
  });
  test('running with no models offers one-click install of the recommendation', () => {
    const v = L.stateView({ state: 'no_models', recommended: { name: 'Qwen 1.5B', ollama_tag: 'q:1.5b', size_gb: 1, fits: true } });
    assert.ok(v.actions.includes('install'));
    assert.match(v.detail, /Qwen 1\.5B/);
    assert.match(v.detail, /fits this machine/);
    assert.equal(v.recommended.ollama_tag, 'q:1.5b');
  });
  test('no models and nothing fits says so honestly', () => {
    const v = L.stateView({ state: 'no_models', recommended: { name: 'Tiny', ollama_tag: 't', size_gb: 1, fits: false } });
    assert.match(v.detail, /larger than this machine/);
  });
  test('no models and no recommendation falls back to the Marketplace', () => {
    const v = L.stateView({ state: 'no_models', recommended: null });
    assert.deepEqual(v.actions.filter((a) => a === 'install'), []);
    assert.ok(v.actions.includes('marketplace'));
  });
  test('ready lists models and has no actions', () => {
    const v = L.stateView({ state: 'ready', models: ['a', 'b', 'c', 'd'] });
    assert.equal(v.tone, 'ok');
    assert.deepEqual(v.actions, []);
    assert.match(v.detail, /4 models: a, b, c…/);
  });

  test('Ollama missing but llama.cpp can serve downloaded models: shown as ready, no nagging actions', () => {
    for (const state of ['not_installed', 'not_running', 'no_models']) {
      const v = L.stateView({ state, fallback_ready: true, llamacpp: { gguf_model_count: 2 } });
      assert.equal(v.state, 'fallback', state);
      assert.equal(v.tone, 'ok');
      assert.deepEqual(v.actions, []);
      assert.match(v.detail, /2 models/);
    }
    assert.match(L.stateView({ state: 'not_installed', fallback_ready: true, llamacpp: { gguf_model_count: 1 } }).detail, /1 model Ollama/);
    // Without the flag the normal guidance still applies.
    assert.equal(L.stateView({ state: 'not_installed', fallback_ready: false }).state, 'not_installed');
  });

  test('backend choice: defaults, notes and warnings per state', () => {
    const auto = L.backendChoiceView({ preference: 'auto', usable: false, gguf_model_count: 0 });
    assert.equal(auto.pref, 'auto');
    assert.deepEqual(auto.options.map((o) => o.id), ['auto', 'ollama', 'llamacpp']);
    assert.match(auto.note, /isn't set up yet, so Auto currently always uses Ollama/);
    assert.equal(auto.warn, false);
    assert.equal(L.backendChoiceView({ preference: 'bogus' }).pref, 'auto');
    assert.equal(L.backendChoiceView(null).pref, 'auto');
    assert.match(L.backendChoiceView({ preference: 'auto', usable: true, gguf_model_count: 3 }).note, /isn't running, uses llama\.cpp/);
    assert.match(L.backendChoiceView({ preference: 'ollama', usable: true, gguf_model_count: 3 }).note, /Always uses Ollama/);
    const notSetUp = L.backendChoiceView({ preference: 'llamacpp', usable: false, gguf_model_count: 5 });
    assert.equal(notSetUp.warn, true);
    assert.match(notSetUp.note, /isn't set up yet/);
    const noModels = L.backendChoiceView({ preference: 'llamacpp', usable: true, gguf_model_count: 0 });
    assert.equal(noModels.warn, true);
    assert.match(noModels.note, /no models yet.*no Ollama needed/);
    const ok = L.backendChoiceView({ preference: 'llamacpp', usable: true, gguf_model_count: 1 });
    assert.equal(ok.warn, false);
    assert.match(ok.models, /1 downloaded model that llama.cpp can run/);
    assert.match(L.backendChoiceView({ preference: 'auto', gguf_model_count: 0 }).models, /No models found yet/);
  });

  test('pull events: progress, success, warning', () => {
    assert.deepEqual(L.describePullEvent({ status: 'pulling x', total: 200, completed: 50 }), { kind: 'progress', text: 'pulling x — 25%', pct: 25 });
    assert.equal(L.describePullEvent({ status: 'success' }).kind, 'success');
    const w = L.describePullEvent({ status: 'warning', code: 'low_free_ram', message: 'tight' });
    assert.equal(w.kind, 'warning'); assert.equal(w.text, 'tight');
  });
  test('pull events: errors keep the reason, code and override flag', () => {
    const e = L.describePullEvent({ status: 'error', code: 'insufficient_ram', error: 'too big', can_override: true });
    assert.equal(e.kind, 'error'); assert.equal(e.text, 'too big'); assert.equal(e.canOverride, true); assert.equal(e.code, 'insufficient_ram');
    const d = L.describePullEvent({ status: 'error', code: 'insufficient_disk', error: 'full' });
    assert.equal(d.canOverride, false);
    assert.equal(L.describePullEvent({ error: 'raw ollama error' }).kind, 'error');
  });
  test('progress never exceeds 100%', () => {
    assert.equal(L.describePullEvent({ status: 's', total: 10, completed: 99 }).pct, 100);
  });

  test('custom ids: OpenRouter accepts vendor/model slugs, bare or prefixed', () => {
    assert.deepEqual(L.parseCustomModelId('anthropic/claude-sonnet-4.5', 'openrouter'), { id: 'anthropic/claude-sonnet-4.5' });
    assert.deepEqual(L.parseCustomModelId('  openrouter/meta-llama/llama-3.3-70b-instruct:free ', 'openrouter'), { id: 'meta-llama/llama-3.3-70b-instruct:free' });
  });
  test('custom ids: every provider maps to the prefix the backend routes on', () => {
    const cases = [
      ['anthropic', 'claude-sonnet-4-5', 'anthropic/claude-sonnet-4-5'],
      ['openai', 'o3', 'openai/o3'],
      ['openai', 'ft:gpt-4o:acme::abc123', 'openai/ft:gpt-4o:acme::abc123'],
      ['google', 'gemini-2.5-pro', 'gemini/gemini-2.5-pro'],
      ['zhipu', 'glm-4.6', 'openai/glm-4.6'],
      ['openrouter', 'openai/gpt-4o', 'openrouter/openai/gpt-4o'],
    ];
    for (const [provider, slug, full] of cases) {
      const parsed = L.parseCustomModelId(slug, provider);
      assert.equal(parsed.error, undefined, `${provider}/${slug}: ${parsed.error}`);
      assert.equal(L.fullCustomModelId(provider, parsed.id), full);
    }
  });
  test('custom ids: a pasted prefix is stripped for any provider', () => {
    assert.equal(L.parseCustomModelId('anthropic/claude-x', 'anthropic').id, 'claude-x');
    assert.equal(L.parseCustomModelId('gemini/gemini-x', 'google').id, 'gemini-x');
    assert.equal(L.parseCustomModelId('google/gemini-x', 'google').id, 'gemini-x');
    assert.equal(L.parseCustomModelId('openai/o3', 'openai').id, 'o3');
  });
  test('custom ids: junk and wrong-provider shapes are rejected with a reason', () => {
    for (const bad of ['', '   ', 'has space', 'https://x.ai/y', 'a//b', 'trailing/', '/lead', 'x;rm -rf /', null, undefined]) {
      assert.ok(L.parseCustomModelId(bad, 'openrouter').error, JSON.stringify(bad));
    }
    assert.match(L.parseCustomModelId('vendor/model', 'anthropic').error, /no "\/"/);
    assert.match(L.parseCustomModelId('claude-x', 'zhipu').error, /start with "glm-"/);
    assert.match(L.parseCustomModelId('glm-4.6', 'openai').error, /Z\.ai/);
    assert.ok(L.parseCustomModelId('x', 'nope').error);
  });
  test('addCustomModel dedupes per provider and never mutates its input', () => {
    const base = [{ provider: 'openrouter', id: 'a/b' }];
    const dup = L.addCustomModel(base, 'openrouter/a/b', 'openrouter');
    assert.equal(dup.duplicate, true); assert.deepEqual(dup.list, base);
    const bad = L.addCustomModel(base, 'no good', 'openrouter');
    assert.ok(bad.error); assert.deepEqual(bad.list, base);
    const other = L.addCustomModel(base, 'o3', 'openai');
    assert.deepEqual(other.list, [...base, { provider: 'openai', id: 'o3' }]);
    assert.equal(base.length, 1);
    const sameSlugOtherProvider = L.addCustomModel([{ provider: 'anthropic', id: 'claude-x' }], 'claude-x', 'openrouter');
    assert.equal(sameSlugOtherProvider.duplicate, false);
  });
  test('stored list: legacy string format migrates, malformed entries are dropped', () => {
    assert.deepEqual(L.normalizeStoredCustomModels(['a/b', 'c/d']), [
      { provider: 'openrouter', id: 'a/b' },
      { provider: 'openrouter', id: 'c/d' },
    ]);
    const mixed = L.normalizeStoredCustomModels([
      { provider: 'openai', id: 'o3' }, { provider: 'openai', id: 'o3' },
      { provider: 'bogus', id: 'x' }, { provider: 'anthropic', id: 'bad/slash' }, null, 7, 'bad id',
    ]);
    assert.deepEqual(mixed, [{ provider: 'openai', id: 'o3' }]);
    assert.deepEqual(L.normalizeStoredCustomModels('garbage'), []);
  });
  test('removeCustomModel removes by the full backend id', () => {
    const list = [{ provider: 'openai', id: 'o3' }, { provider: 'anthropic', id: 'claude-x' }];
    assert.deepEqual(L.removeCustomModel(list, 'openai/o3'), [{ provider: 'anthropic', id: 'claude-x' }]);
    assert.deepEqual(L.removeCustomModel(null, 'openai/o3'), []);
  });
  test('llama.cpp set up with no models offers a direct install, no Ollama needed', () => {
    const rec = { name: 'Qwen2.5 Coder 1.5B', size_gb: 1, fits: true, ollama_tag: 'qwen2.5-coder:1.5b' };
    const v = L.stateView({ state: 'not_installed', llamacpp_needs_model: true, recommended: rec });
    assert.equal(v.state, 'llamacpp_no_models');
    assert.equal(v.tone, 'warn');
    assert.deepEqual(v.actions, ['install', 'marketplace', 'recheck']);
    assert.equal(v.recommended.ollama_tag, 'qwen2.5-coder:1.5b');
    assert.match(v.detail, /no Ollama needed/);
    const none = L.stateView({ state: 'not_installed', llamacpp_needs_model: true, recommended: null });
    assert.deepEqual(none.actions, ['marketplace', 'recheck']);
    // Ready Ollama never shows it; a stale flag with models present is ignored by the backend.
    assert.equal(L.stateView({ state: 'not_installed', llamacpp_needs_model: false }).state, 'not_installed');
  });
  test('picker search matches all terms in any order, case-insensitively', () => {
    const models = [
      { id: 'openrouter/anthropic/claude-sonnet-4.5', label: 'Claude Sonnet 4.5 (OpenRouter)' },
      { id: 'openrouter/openai/gpt-4o', label: 'GPT-4o (OpenRouter)' },
    ];
    assert.equal(L.filterModelsByQuery(models, 'SONNET claude').length, 1);
    assert.equal(L.filterModelsByQuery(models, '').length, 2);
    assert.equal(L.filterModelsByQuery(models, 'gemini').length, 0);
    assert.equal(L.filterModelsByQuery(models, 'openai/gpt')[0].id, 'openrouter/openai/gpt-4o');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
