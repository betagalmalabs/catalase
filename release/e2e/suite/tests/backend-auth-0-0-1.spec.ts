import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { waitForBackendHealthy } from '../fixtures/backend';

/**
 * 0.0.1-alpha's new backend auth token.
 *
 * Release notes: "The local AI backend now requires a token; web pages and other programs
 * can no longer reach it."
 * Feature summary: "The local AI backend requires a per-session token, so other programs
 * and web pages cannot talk to it."
 *
 * This is the first release where the backend is not wide open on loopback, so it gets a
 * real guard. The threat model the implementation states (main/backendToken.js) is worth
 * quoting because it is what these assertions encode:
 *
 *     "loopback is reachable from any web page the user visits, and browsers don't apply
 *      CORS to WebSockets"
 *
 * So the properties that matter are not just "a route 401s without a header". They are:
 *   1. every data route rejects an unauthenticated request;
 *   2. the token must arrive in the HEADER -- not a query string, and above all not a
 *      cookie, because a cookie is the one credential a browser would attach by itself;
 *   3. the WebSocket upgrade is rejected too, since CORS never protects it;
 *   4. a near-miss token (wrong case, one character off) is rejected, i.e. the comparison
 *      is exact rather than a prefix/loose match.
 *
 * /health is deliberately NOT part of (1): it is a liveness probe that carries no data, and
 * this suite's own readiness helpers depend on it being reachable. It is asserted OPEN on
 * purpose, so that a future change which closes it shows up here as a decision rather than
 * as a mysterious timeout in twenty other specs.
 *
 * TOKEN SOURCE: ~/.catalase/backend-token. main/backendToken.js keeps a per-spawn random
 * token in memory and falls back to this file when it adopted a backend it did not spawn,
 * so the file is not obviously authoritative. Measured on this build, in all three
 * scenarios (app-spawned, orphan-started, orphan-adopted), the file tracked the token the
 * live backend actually accepts -- the backend rewrites it on startup. The test asserts
 * that rather than assuming it, because every other assertion here depends on holding a
 * token that really is the right one: a 401 from the wrong token would otherwise look
 * exactly like a 401 from working auth, and the whole spec would pass vacuously.
 */

const TOKEN_FILE = path.join(os.homedir(), '.catalase', 'backend-token');
const BASE = 'http://127.0.0.1:7432';
const TOKEN_HEADER = 'X-Catalase-Token';

/** Data routes that exist on this build and return 200 with a valid token. */
const AUTHED_ROUTE = '/system/inference-backend';

test.describe('backend auth token (0.0.1-alpha)', () => {
  test('the backend requires a token, in the header, and rejects near misses', async ({}, testInfo) => {
    testInfo.setTimeout(300_000);
    const { app, window } = await launchCatalase();
    try {
      expect(await waitForBackendHealthy(240_000), 'the backend must be up before auth can be tested').toBe(true);

      const token = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();
      expect(token, 'the token file should hold a 32-byte hex token').toMatch(/^[0-9a-f]{64}$/);

      // Precondition: this really is the live token. Everything below is only
      // meaningful if a correct token gets through.
      expect(
        await status(AUTHED_ROUTE, { [TOKEN_HEADER]: token }),
        `the token in ${TOKEN_FILE} must be the one the live backend accepts, or every 401 ` +
          'below would be ambiguous'
      ).toBe(200);

      // 1. /health stays open by design.
      expect(await status('/health', {}), '/health is a liveness probe and carries no data').toBe(200);

      // 2. the same data route without a token.
      expect(await status(AUTHED_ROUTE, {}), 'an unauthenticated data request must be rejected').toBe(401);

      // 3. near misses: exact comparison, not loose or case-insensitive.
      const nearMisses: Array<[string, string]> = [
        ['empty', ''],
        ['one character', 'x'],
        ['right length, wrong value', 'a'.repeat(64)],
        ['correct token, uppercased', token.toUpperCase()],
        ['correct token, last character changed', token.slice(0, 63) + (token.endsWith('0') ? '1' : '0')],
        ['correct token, truncated by one', token.slice(0, 63)],
      ];
      // NOT included above: the correct token with a trailing space. That one returns 200,
      // and correctly so -- RFC 7230 treats leading/trailing whitespace around a header
      // value as optional whitespace that the HTTP parser strips, so the backend is handed
      // the bare token and never sees the space. Asserting 401 there tested the HTTP
      // library's conformance rather than this application's comparison, and failed for
      // that reason on the first run of this spec.

      for (const [label, value] of nearMisses) {
        expect(await status(AUTHED_ROUTE, { [TOKEN_HEADER]: value }), `token "${label}" must be rejected`).toBe(401);
      }

      // 4. the token must be a header. A query string is loggable and leaks through
      // Referer; a cookie is worse, because it is the one credential a browser attaches
      // to a cross-site request on its own.
      expect(
        await status(`${AUTHED_ROUTE}?token=${token}`, {}),
        'a token in the query string must not authenticate the request'
      ).toBe(401);
      expect(
        await status(AUTHED_ROUTE, { Cookie: `${TOKEN_HEADER}=${token}` }),
        'a token in a cookie must not authenticate the request - a browser would send it automatically'
      ).toBe(401);

      // 5. the renderer itself is unaffected: the app holds the token and still works.
      const rendererHealth = await window.evaluate(async () => (await fetch('http://127.0.0.1:7432/health')).status);
      expect(rendererHealth, 'the app itself must still reach its backend').toBe(200);
    } finally {
      await closeCatalaseWithin(app);
    }
  });

  /**
   * The WHOLE surface, enumerated from the backend's own OpenAPI document rather than from a
   * hand-written list.
   *
   * This test exists because of a specific mistake. An earlier shell probe printed
   *
   *     routes reachable WITHOUT a token: 0
   *
   * which looked like proof that the entire API is protected. It was vacuously true over an
   * EMPTY SET: that run held a stale token, the /openapi.json fetch it enumerated from
   * returned 401, the route list came back empty, and a loop over nothing found nothing.
   * A count of violations is meaningless unless the population is also asserted, so this
   * test asserts BOTH: that a substantial number of routes were examined, and that none of
   * them answered without a token.
   *
   * Scope: GET routes with no path parameters. A route with a {placeholder} needs a real id
   * to be meaningful, and POST/DELETE routes are deliberately not probed -- an
   * unauthenticated POST that is NOT rejected would change state on the user's machine, and
   * this suite does not do that to find out.
   */
  test('no GET route in the OpenAPI document is reachable without a token', async ({}, testInfo) => {
    testInfo.setTimeout(300_000);
    const { app, window } = await launchCatalase();
    try {
      expect(await waitForBackendHealthy(240_000), 'the backend must be up').toBe(true);
      const token = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();

      const spec = (await window.evaluate(
        async () => (await fetch('http://127.0.0.1:7432/openapi.json')).json()
      )) as { paths?: Record<string, Record<string, unknown>> };

      const routes = Object.entries(spec.paths ?? {})
        .filter(([routePath]) => !routePath.includes('{'))
        .filter(([, methods]) => Object.keys(methods).some((m) => m.toLowerCase() === 'get'))
        .map(([routePath]) => routePath)
        .sort();

      console.log(`enumerated ${routes.length} parameterless GET routes from /openapi.json`);
      testInfo.annotations.push({ type: 'routes', description: `${routes.length}: ${routes.join(' ')}` });

      // Guard against the empty-set trap this test was written for.
      expect(
        routes.length,
        'the OpenAPI document must yield a real route list, or the assertion below proves nothing'
      ).toBeGreaterThan(10);

      const reachable: string[] = [];
      const errored: string[] = [];
      for (const routePath of routes) {
        const code = await status(routePath, {});
        if (code === 200) reachable.push(routePath);
        else if (typeof code !== 'number') errored.push(`${routePath} (${code})`);
      }

      console.log(`reachable without a token: ${reachable.length}`);
      for (const r of reachable) console.log('  !!', r);
      if (errored.length) console.log('could not be probed:', errored.join(', '));

      // /health is open by design and asserted so in the test above.
      expect(
        reachable.filter((r) => r !== '/health'),
        `${routes.length} parameterless GET routes were probed; any listed here answered a ` +
          'request from this process, which holds no token'
      ).toEqual([]);

      // And a valid token must still work, so "all 401" cannot be a dead backend.
      expect(
        await status(routes.find((r) => r !== '/health') ?? '/health', { [TOKEN_HEADER]: token }),
        'a valid token must still be served, or the backend is simply down'
      ).not.toBe(401);
    } finally {
      await closeCatalaseWithin(app);
    }
  });

  /**
   * The WebSocket half, separated because it is the case the implementation's own comment
   * calls out as the reason a token was needed at all: "browsers don't apply CORS to
   * WebSockets", so same-origin policy is no defence and the upgrade itself must be
   * authenticated.
   *
   * Driven from the RENDERER's WebSocket (not a Node client) so the request carries a real
   * browser Origin and looks like what a malicious page would send. A rejected upgrade
   * surfaces as an 'error'/'close' event rather than an HTTP status, so the assertion is
   * "the socket did not open", which is the property that matters.
   */
  test('a WebSocket upgrade without a token is rejected', async ({}, testInfo) => {
    testInfo.setTimeout(300_000);
    const { app, window } = await launchCatalase();
    try {
      expect(await waitForBackendHealthy(240_000), 'the backend must be up').toBe(true);

      const results = await window.evaluate(async () => {
        const paths = ['/ws', '/ws/chat', '/chat/ws', '/ws/agent'];
        const out: Record<string, string> = {};
        await Promise.all(
          paths.map(
            (p) =>
              new Promise<void>((resolve) => {
                let ws: WebSocket;
                try {
                  ws = new WebSocket(`ws://127.0.0.1:7432${p}`);
                } catch (e) {
                  out[p] = `threw: ${String(e)}`;
                  resolve();
                  return;
                }
                const done = (verdict: string) => {
                  out[p] = verdict;
                  try {
                    ws.close();
                  } catch {
                    /* already closed */
                  }
                  resolve();
                };
                ws.onopen = () => done('OPENED');
                ws.onerror = () => done('rejected');
                ws.onclose = (ev) => done(`closed(${ev.code})`);
                setTimeout(() => done('timeout'), 10_000);
              })
          )
        );
        return out;
      });

      testInfo.annotations.push({ type: 'measured', description: JSON.stringify(results) });
      for (const [wsPath, verdict] of Object.entries(results)) {
        expect(verdict, `ws://127.0.0.1:7432${wsPath} must not accept an unauthenticated upgrade`).not.toBe('OPENED');
      }
    } finally {
      await closeCatalaseWithin(app);
    }
  });
});

async function status(urlPath: string, headers: Record<string, string>): Promise<number | string> {
  try {
    const res = await fetch(`${BASE}${urlPath}`, { headers });
    return res.status;
  } catch (err) {
    return `ERR ${(err as Error).message}`;
  }
}
