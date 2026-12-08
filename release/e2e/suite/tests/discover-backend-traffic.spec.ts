import { test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { ChatPanel } from '../page-objects/ChatPanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface CapturedCall {
  method: string;
  url: string;
  requestBody: string | null;
  status: number | null;
  responseBody: string | null;
  error: string | null;
}

// Utility, not a pass/fail check: records every HTTP call the renderer makes to the local
// ai-backend (127.0.0.1:7432 confirmed listening — see documents/Findings.md) during a
// real chat interaction, so Layer A contract tests can be written against real endpoints
// instead of guesses. Run with: npm test -- discover-backend-traffic
test('capture 127.0.0.1 backend traffic during a chat interaction', async ({}, testInfo) => {
  // The chat wait below allows up to 90s (cold model/backend start), which exceeds
  // playwright.config.ts's global 60s test timeout — found for real when a run right
  // after killing ai-backend.exe (see documents/Findings.md) timed out at the outer 60s
  // limit before the inner wait's own allowance was used up.
  testInfo.setTimeout(120_000);
  const { app, window } = await launchCatalase();
  const calls: CapturedCall[] = [];

  // Page-level network events (renderer's own fetch/XHR) — kept as a cheap secondary
  // check, but a first run of this test found nothing here: the renderer doesn't call
  // 127.0.0.1:7432 directly. The persistent loopback sockets seen during initial recon
  // (documents/Findings.md) point to the Electron MAIN process talking to ai-backend
  // instead, which page-level listeners can't see — patched separately below via
  // app.evaluate(), which runs inside the main process itself.
  window.on('requestfinished', async (request) => {
    if (!request.url().includes('127.0.0.1')) return;
    const response = await request.response();
    let responseBody: string | null = null;
    try {
      responseBody = response ? await response.text() : null;
    } catch {
      responseBody = '<unreadable>';
    }
    calls.push({
      method: request.method(),
      url: request.url(),
      requestBody: request.postData(),
      status: response?.status() ?? null,
      responseBody,
      error: null,
    });
  });

  window.on('requestfailed', (request) => {
    if (!request.url().includes('127.0.0.1')) return;
    calls.push({
      method: request.method(),
      url: request.url(),
      requestBody: request.postData(),
      status: null,
      responseBody: null,
      error: request.failure()?.errorText ?? 'unknown failure',
    });
  });

  // Main-process patch: hook Node's http/https, since we don't know which one ai-backend
  // calls are made through. Two dead ends first: `require` is undefined in this context
  // (main process is ESM), and dynamic `import()` fails with "A dynamic import callback
  // was not specified" — Playwright's evaluate() runs via CDP Runtime.evaluate in an
  // isolated context that doesn't wire one up. `process.getBuiltinModule()` (Node 22+)
  // sidesteps both: no import/require needed for core modules. Electron's own
  // `net.request` isn't reachable this way (not a Node core module) — dropped for this
  // pass; http/https + global fetch covers the common cases.
  await app.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    g.__capturedCalls = [];

    if (typeof g.fetch === 'function') {
      const origFetch = g.fetch;
      g.fetch = async (input: any, init: any) => {
        const url = typeof input === 'string' ? input : input?.url;
        const res = await origFetch(input, init);
        if (url && url.includes('127.0.0.1')) {
          let body: string | null = null;
          try {
            body = await res.clone().text();
          } catch {
            body = '<unreadable>';
          }
          g.__capturedCalls.push({
            via: 'fetch',
            method: init?.method || 'GET',
            url,
            requestBody: init?.body ?? null,
            status: res.status,
            responseBody: body,
          });
        }
        return res;
      };
    }

    for (const modName of ['http', 'https']) {
      const mod: any = (process as any).getBuiltinModule(modName);
      for (const fnName of ['request', 'get']) {
        const orig = mod[fnName];
        mod[fnName] = function (...args: any[]) {
          const req = orig.apply(this, args);
          let urlStr = '';
          try {
            urlStr =
              typeof args[0] === 'string'
                ? args[0]
                : `${args[0]?.protocol || 'http:'}//${args[0]?.host || args[0]?.hostname}:${args[0]?.port || ''}${args[0]?.path || ''}`;
          } catch {
            /* ignore */
          }
          if (urlStr.includes('127.0.0.1')) {
            let reqBody = '';
            const origWrite = req.write?.bind(req);
            if (origWrite) {
              req.write = (chunk: any, ...rest: any[]) => {
                reqBody += chunk?.toString?.() ?? '';
                return origWrite(chunk, ...rest);
              };
            }
            req.on('response', (res: any) => {
              let resBody = '';
              res.on('data', (c: any) => (resBody += c.toString()));
              res.on('end', () => {
                g.__capturedCalls.push({
                  via: modName,
                  method: args[0]?.method || 'GET',
                  url: urlStr,
                  requestBody: reqBody,
                  status: res.statusCode,
                  responseBody: resBody,
                });
              });
            });
          }
          return req;
        };
      }
    }
  });

  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    await chat.ask('Say "test ok" and nothing else.');
    const inProgress = window.getByText(/Analyzing your request/i);
    await inProgress.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
    await inProgress.waitFor({ state: 'hidden', timeout: 90_000 }).catch(() => {});
    await window.waitForTimeout(1000); // let any trailing calls finish

    const mainProcessCalls = await app.evaluate(() => (globalThis as any).__capturedCalls || []);

    const outDir = path.resolve(__dirname, '../artifacts/discovery');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
      path.join(outDir, 'backend-traffic.json'),
      JSON.stringify({ rendererPageCalls: calls, mainProcessCalls }, null, 2),
      'utf-8'
    );
  } finally {
    await closeCatalaseWithin(app);
  }
});
