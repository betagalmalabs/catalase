import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { CONNECTED_TEXT, CONNECT_TIMEOUT_MS } from '../fixtures/status';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The workspace root the /mcp, /commands and /session endpoints are asked about. It only has to
// be a real folder; global-setup.ts creates this one, so it works wherever the suite is checked
// out (a developer machine, a CI runner), unlike a hard-coded drive path.
const SAMPLE_PROJECT = path
  .resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/sample-project')
  .replace(/\\/g, '/');

/**
 * LAYER A — ai-backend contract tests. Revived for 0.0.4.
 *
 * In 0.0.1 this layer was deprioritized: three independent capture points (renderer
 * network events, main-process `fetch`, main-process `http`/`https`) all came back empty,
 * and the conclusion was that everything flowed over a persistent socket opened at boot,
 * leaving no HTTP surface to test black-box (documents/Findings.md, "Backend traffic
 * capture attempt").
 *
 * 0.0.4 changes that completely. The backend is a FastAPI service on 127.0.0.1:7432 with
 * a real, enumerable REST surface that BOTH processes now call with plain `fetch`:
 *   - main process : GET /health, POST /settings/test-key  (main/aiBackend.js, main/main.js)
 *   - renderer     : /effort-levels, /ollama/models, /ollama/pull, /coding-plans,
 *                    /marketplace/models[/{id}], /claude-code-cli/status + /install,
 *                    /git/generate-commit-message, /git/explain-diff, /commands,
 *                    /mcp/status, /session/history, /repo-map/*, /vcm/snapshot,
 *                    /vcm/restore-prompt, /api/complete/latency-expectations
 *
 * Chat itself still rides a WebSocket (ws://localhost:7432/), which is why the 0.0.1
 * capture saw nothing — that part of the original diagnosis was correct.
 *
 * These run through the app's own renderer (`window.evaluate` + `fetch`) rather than from
 * Node, so they exercise the same stack a real user session does and only need the app
 * running rather than a separately-managed backend process.
 *
 * Deliberately NOT asserted: exact model catalogues, version strings, GPU tiers, or
 * anything else that legitimately varies per machine. These assert the CONTRACT (status
 * code and response shape) — what a black-box suite can fairly hold the backend to.
 */

interface Probe {
  status: number;
  body: unknown;
  error?: string;
}

async function get(window: Page, path: string): Promise<Probe> {
  return window.evaluate(async (p) => {
    try {
      const res = await fetch(`http://127.0.0.1:7432${p}`);
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Non-JSON response — keep the raw text so a failure message is readable.
      }
      return { status: res.status, body };
    } catch (e) {
      return { status: 0, body: null, error: (e as Error).message };
    }
  }, path);
}

test.describe('ai-backend REST contract', () => {
  let app: Awaited<ReturnType<typeof launchCatalase>>['app'];
  let window: Page;

  // One app instance for the whole file: these are read-only GETs against a service the
  // app already runs, so relaunching per test would multiply the slowest part of the run
  // (a full Electron cold start) for no isolation benefit.
  test.beforeAll(async () => {
    ({ app, window } = await launchCatalase());
    await new OnboardingModal(window).dismissIfPresent();
    // The renderer status line is the app own readiness signal for the backend.
    await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: CONNECT_TIMEOUT_MS });
  });

  test.afterAll(async () => {
    await closeCatalaseWithin(app);
  });

  /**
   * `/health` also reports the backend's version, and that is load-bearing as of the
   * releases between 1.0.12 and 1.0.22: `aiBackend.js` reuses an orphan backend found on
   * port 7432 only when it answers healthy AND reports the same version as the app.
   * Anything else — unhealthy, or healthy with a different or missing version — gets killed
   * and replaced. The source records why: a fresh 1.0.19 install kept talking to a leftover
   * 1.0.18 backend and silently showed 1.0.18's behaviour with no warning anywhere.
   *
   * So a `/health` that stopped reporting a version would not fail loudly — it would
   * quietly make every launch kill and respawn a perfectly good backend.
   */
  test('GET /health reports ok and the version the app matches against', async ({}, testInfo) => {
    const res = await get(window, '/health');
    expect(res.status, res.error).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });

    testInfo.annotations.push({ type: 'measured', description: `/health -> ${JSON.stringify(res.body)}` });
    // Semver with an OPTIONAL prerelease suffix. This was /^\d+\.\d+\.\d+$/ until
    // 0.0.1-alpha, which reports "0.0.1-alpha" and failed it. The suffix is legitimate
    // semver and the release notes explain why this line needs one (a leading zero is not
    // allowed in a semver core, so the build is 0.0.1-alpha and the display label is
    // 0.0.01-Alpha). What this assertion is actually protecting is unchanged: aiBackend.js
    // reuses an orphan backend on port 7432 only when it reports the SAME version string as
    // the app, so a /health that stopped reporting a version would not fail loudly -- it
    // would quietly make every launch kill and respawn a perfectly good backend.
    expect(
      String(res.body.version ?? ''),
      'reuse of a running backend is decided on this version, so it has to be there'
    ).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });

  test('GET /effort-levels returns the levels the chat effort picker is built from', async () => {
    const res = await get(window, '/effort-levels');
    expect(res.status).toBe(200);
    const body = res.body as { levels: string[]; capable_model_prefixes: string[] };
    expect(Array.isArray(body.levels)).toBe(true);
    expect(body.levels.length).toBeGreaterThan(0);
    // The renderer hides the effort <select> entirely unless the active model matches one
    // of these prefixes, so an empty list would silently disable the feature.
    expect(Array.isArray(body.capable_model_prefixes)).toBe(true);
  });

  test('GET /ollama/models returns entries in the shape onboarding and Settings render', async () => {
    const res = await get(window, '/ollama/models');
    expect(res.status).toBe(200);
    const body = res.body as { models: Array<{ name?: string; model?: string }> };
    expect(Array.isArray(body.models)).toBe(true);
    // Both onboarding and the Settings Ollama section render each entry as
    // `name || model`, so every entry must carry at least one of the two.
    for (const m of body.models) {
      expect(m.name ?? m.model, `entry has neither name nor model: ${JSON.stringify(m)}`).toBeTruthy();
    }
  });

  test('GET /marketplace/models returns a catalogue the Marketplace panel can render', async () => {
    const res = await get(window, '/marketplace/models');
    expect(res.status).toBe(200);
    const body = res.body as { models: Array<{ id: string; name: string }> };
    expect(Array.isArray(body.models)).toBe(true);
    expect(body.models.length).toBeGreaterThan(0);
    for (const m of body.models) {
      expect(m.id, 'marketplace entry needs an id (it is the detail-route key)').toBeTruthy();
      expect(m.name, 'marketplace entry needs a display name').toBeTruthy();
    }
  });

  test('GET /coding-plans returns providers with the fields onboarding reads', async () => {
    const res = await get(window, '/coding-plans');
    expect(res.status).toBe(200);
    const body = res.body as { providers: Array<{ id: string; label: string; implemented: boolean }> };
    expect(Array.isArray(body.providers)).toBe(true);
    expect(body.providers.length).toBeGreaterThan(0);
    for (const p of body.providers) {
      expect(p.id).toBeTruthy();
      expect(p.label).toBeTruthy();
      expect(typeof p.implemented).toBe('boolean');
    }
  });

  test('GET /claude-code-cli/status returns a boolean install state', async () => {
    const res = await get(window, '/claude-code-cli/status');
    expect(res.status).toBe(200);
    const body = res.body as { installed: boolean };
    // Only `installed` is machine-independent — version / logged_in / subscription_type
    // all legitimately vary, so they are deliberately not asserted.
    expect(typeof body.installed).toBe('boolean');
  });

  test('GET /api/complete/latency-expectations returns a tier and a matching message', async () => {
    const res = await get(window, '/api/complete/latency-expectations');
    expect(res.status).toBe(200);
    const body = res.body as { tier: string; message: string; all: Record<string, string> };
    expect(body.tier).toBeTruthy();
    expect(body.message).toBeTruthy();
    expect(body.all[body.tier], 'the reported tier must exist in the `all` map').toBeTruthy();
  });

  test('GET /mcp/status and /commands accept a workspace root and return arrays', async () => {
    const root = encodeURIComponent(SAMPLE_PROJECT);

    const mcp = await get(window, `/mcp/status?root=${root}`);
    expect(mcp.status).toBe(200);
    expect(Array.isArray((mcp.body as { servers: unknown[] }).servers)).toBe(true);

    const commands = await get(window, `/commands?root=${root}`);
    expect(commands.status).toBe(200);
    expect(Array.isArray((commands.body as { commands: unknown[] }).commands)).toBe(true);
  });

  test('GET /session/history requires session_id, not just root', async () => {
    // Contract guard: the renderer always sends `?root=...&session_id=...&limit=...`.
    // Sending only `root` must stay a clean 422 with a FastAPI-shaped `detail` — a
    // 200-with-empty-history would silently mask a renderer bug if session_id were ever
    // dropped from the query string.
    const root = encodeURIComponent(SAMPLE_PROJECT);
    const res = await get(window, `/session/history?root=${root}`);
    expect(res.status).toBe(422);
    const body = res.body as { detail: Array<{ loc: string[] }> };
    expect(body.detail.some((d) => d.loc.includes('session_id'))).toBe(true);
  });

  test('an unknown path returns 404 rather than hanging or 500ing', async () => {
    const res = await get(window, '/definitely-not-a-real-endpoint');
    expect(res.status).toBe(404);
  });
});
