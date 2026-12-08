import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { waitForBackendHealthy } from '../fixtures/backend';

/**
 * Why a token-protected route answers 200 to the renderer and 401 to everything else.
 *
 * Established facts going in:
 *   - GET /system/inference-backend from Node/PowerShell with no token  -> 401
 *   - GET /system/inference-backend from the RENDERER with no token     -> 200
 *   - the renderer bundle contains the string "X-Catalase-Token" ZERO times, does not wrap
 *     window.fetch, and main/ registers no session.webRequest.onBeforeSendHeaders hook, so
 *     the renderer demonstrably does not attach the token
 *   - main.js:490 is `win.loadFile(indexPath)`, so the renderer page is a file:// origin
 *     and its cross-origin fetch carries `Origin: null`
 *
 * Something in the REQUEST ITSELF is therefore being treated as authorisation. This spec
 * finds out what, by replaying the same request from the test process (which is "another
 * program" in exactly the sense the release notes mean) with one candidate header at a
 * time:
 *
 *     Release notes:    "The local AI backend now requires a token; web pages and other
 *                        programs can no longer reach it."
 *     Feature summary:  "The local AI backend requires a per-session token, so other
 *                        programs and web pages cannot talk to it."
 *
 * Whatever the mechanism is, it decides how much those two sentences are worth. A header
 * any local process can set is not an authorisation boundary, and `Origin: null` in
 * particular is also what a sandboxed iframe and a file:// page in the user's own browser
 * send.
 *
 * The assertion at the end is the security property, not the mechanism: a request from
 * another program that carries no valid token must not be served.
 */

const BASE = 'http://127.0.0.1:7432';
const PROBE = '/system/inference-backend';
const TOKEN_FILE = path.join(os.homedir(), '.catalase', 'backend-token');

test('what makes the backend accept an untokened request', async ({}, testInfo) => {
  testInfo.setTimeout(300_000);
  const { app, window } = await launchCatalase();
  try {
    expect(await waitForBackendHealthy(240_000), 'the backend must be up').toBe(true);

    const token = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();
    const ua = await window.evaluate(() => navigator.userAgent);
    const origin = await window.evaluate(() => window.location.origin);
    console.log('renderer userAgent :', ua);
    console.log('renderer origin    :', origin);

    // Baseline: the renderer really does get 200 without a token.
    const fromRenderer = await window.evaluate(
      async (p) => (await fetch(`http://127.0.0.1:7432${p}`)).status,
      PROBE
    );
    console.log('\nrenderer, no token :', fromRenderer);

    // Now the same request from this process, one candidate at a time.
    const cases: Array<[string, Record<string, string>]> = [
      ['(nothing)', {}],
      ['valid token', { 'X-Catalase-Token': token }],
      ['Origin: null', { Origin: 'null' }],
      ['Origin: file://', { Origin: 'file://' }],
      ['Origin: https://evil.example', { Origin: 'https://evil.example' }],
      ['Origin: http://localhost:3000', { Origin: 'http://localhost:3000' }],
      ['renderer User-Agent', { 'User-Agent': ua }],
      ['UA containing Electron', { 'User-Agent': 'Mozilla/5.0 Electron/32.3.3' }],
      ['UA containing Catalase', { 'User-Agent': 'Catalase/0.0.1-alpha' }],
      ['Sec-Fetch-Site: cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
      ['Sec-Fetch-Mode: cors', { 'Sec-Fetch-Mode': 'cors' }],
      ['Referer: file:///', { Referer: 'file:///' }],
      ['full renderer header set', {
        Origin: 'null',
        'User-Agent': ua,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        Accept: '*/*',
      }],
    ];

    const results: Array<[string, number | string]> = [];
    console.log('\n--- the same GET, from this (non-app) process ---');
    for (const [label, headers] of cases) {
      const code = await status(PROBE, headers);
      results.push([label, code]);
      console.log(`  ${label.padEnd(30)} -> ${code}`);
    }
    testInfo.annotations.push({ type: 'measured', description: JSON.stringify(results) });

    const allowedWithoutToken = results.filter(
      ([label, code]) => code === 200 && label !== 'valid token'
    );
    console.log('\ncombinations accepted WITHOUT a valid token:', allowedWithoutToken.length);
    for (const [label] of allowedWithoutToken) console.log('  !!', label);

    // Sanity: a valid token must work, or everything above is meaningless.
    expect(
      results.find(([l]) => l === 'valid token')?.[1],
      'precondition: a valid token must be accepted'
    ).toBe(200);

    expect(
      allowedWithoutToken.map(([l]) => l),
      'The release notes say "web pages and other programs can no longer reach it". Any ' +
        'header combination listed here was accepted from a process that holds no token, ' +
        'so it is a header-spoofing bypass of the token rather than an authorisation check.'
    ).toEqual([]);
  } finally {
    await closeCatalaseWithin(app);
  }
});

async function status(urlPath: string, headers: Record<string, string>): Promise<number | string> {
  try {
    const res = await fetch(`${BASE}${urlPath}`, { headers });
    return res.status;
  } catch (err) {
    return `ERR ${(err as Error).message}`;
  }
}
