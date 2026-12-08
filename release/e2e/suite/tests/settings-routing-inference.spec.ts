import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';
import { CONNECTED_TEXT } from '../fixtures/status';

/**
 * 1.0.0 Settings additions: per-task model routing, the llama.cpp local-inference backend,
 * and the Zhipu key-slot split.
 *
 *   - Model routing: GET/POST /settings/task-model-overrides, rendered in
 *     #model-routing-body as one row per task.
 *   - Local inference: GET /system/inference-backend (hardware report and recommendation),
 *     GET .../interpreter-candidates, POST .../interpreter (which, per the release notes,
 *     "actually launches it and checks" before trusting it).
 *   - Zhipu: 'zhipu' and 'zhipu_coding_plan' are now separate key slots.
 *
 * WHAT IS DELIBERATELY NOT DONE
 *
 * The suite drives the tester's real app data. So nothing here saves an API key -- that
 * would overwrite a real credential, and the encrypted store cannot be restored from
 * outside. The key-slot split is checked through listKeys(), which is read-only. Overrides
 * and the interpreter setting ARE written, so each test records the starting state and
 * puts it back in `finally`.
 *
 * That routed calls really use the overridden model needs a paid provider key, so it stays
 * out of scope here; what is covered is the contract the renderer depends on.
 */

const TASKS = ['chat', 'commit_message', 'pr_description', 'explain_diff', 'code_review'];

interface Probe {
  status: number;
  body: any;
}

async function call(window: Page, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Probe> {
  return window.evaluate(
    async ([m, p, b]) => {
      const res = await fetch(`http://127.0.0.1:7432${p}`, {
        method: m,
        headers: b === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: b === undefined ? undefined : JSON.stringify(b),
      });
      const text = await res.text();
      try {
        return { status: res.status, body: JSON.parse(text) };
      } catch {
        return { status: res.status, body: text };
      }
    },
    [method, path, body] as const
  );
}

test.describe('1.0.0 settings: model routing, local inference, key slots', () => {
  let app: Awaited<ReturnType<typeof launchCatalase>>['app'];
  let window: Page;

  test.beforeAll(async () => {
    ({ app, window } = await launchCatalase());
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: 60_000 });
  });

  test.afterAll(async () => {
    await closeCatalaseWithin(app);
  });

  test('task model overrides round-trip, reject unknown tasks, and clear with an empty value', async () => {
    const original = (await call(window, 'GET', '/settings/task-model-overrides')).body.overrides as Record<string, string>;
    expect(typeof original).toBe('object');

    try {
      const set = await call(window, 'POST', '/settings/task-model-overrides', {
        overrides: { commit_message: 'anthropic/claude-sonnet-5' },
      });
      expect(set.status).toBe(200);
      expect((await call(window, 'GET', '/settings/task-model-overrides')).body.overrides).toMatchObject({
        commit_message: 'anthropic/claude-sonnet-5',
      });

      const unknown = await call(window, 'POST', '/settings/task-model-overrides', {
        overrides: { not_a_task: 'x/y' },
      });
      expect(unknown.status).toBe(400);
      expect(unknown.body.error?.code).toBe('BAD_REQUEST');

      // Empty means "Use default" in the UI -- it must remove the entry, not store "".
      await call(window, 'POST', '/settings/task-model-overrides', { overrides: { commit_message: '' } });
      const cleared = (await call(window, 'GET', '/settings/task-model-overrides')).body.overrides;
      expect(cleared).not.toHaveProperty('commit_message');
    } finally {
      const restore: Record<string, string> = Object.fromEntries(TASKS.map((t) => [t, original[t] ?? '']));
      await call(window, 'POST', '/settings/task-model-overrides', { overrides: restore });
    }
  });

  test('every routable task has a row in Settings -> Model routing', async () => {
    const settings = new SettingsPanel(window);
    // Not the toolbar button -- see SettingsPanel.openForTest (B14, B16).
    await settings.openForTest();
    try {
      // 0.0.1-alpha made the sections collapsible and remembers which were closed, so a
      // section the user (or an earlier test) collapsed is genuinely hidden. Both sections
      // this test reads have to be expanded first -- see SettingsPanel.expandSection.
      await settings.expandSection('Model routing');
      const body = window.locator('#model-routing-body');
      await expect(body).toBeVisible({ timeout: 15_000 });
      for (const label of ['Chat', 'Commit messages', 'PR title/body/changelog', 'Explain diff', 'Code review']) {
        await expect(body.getByText(label, { exact: false }).first(), `routing row for ${label}`).toBeVisible();
      }
      // The local-inference section renders its hardware report from the backend.
      await settings.expandSection('Local inference backend');
      await expect(window.locator('#inference-backend-body')).not.toContainText('Checking hardware', {
        timeout: 30_000,
      });
    } finally {
      await settings.closeButton.click();
    }
  });

  // Was @known-bug on 1.0.26, when this route returned 500 (B13 —
  // tests/inference-backend-1-0-26.spec.ts carries the evidence and the root cause). The
  // tag said it would come off when the route answered 200 again; on 1.0.27 it does, so it
  // has. The test itself is unchanged and has asserted the right contract throughout.
  test('GET /system/inference-backend reports hardware and a recommendation', async () => {
    const res = await call(window, 'GET', '/system/inference-backend');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      usable: expect.any(Boolean),
      llamacpp_available: expect.any(Boolean),
      recommended_backend: expect.any(String),
      hardware: { total_ram_gb: expect.any(Number) },
    });
    // The installer is a frozen build, which is why llama.cpp can only be reached through an
    // external interpreter (release notes, feature C).
    expect(res.body.is_frozen_build).toBe(true);

    const candidates = await call(window, 'GET', '/system/inference-backend/interpreter-candidates');
    expect(candidates.status).toBe(200);
    expect(Array.isArray(candidates.body.candidates)).toBe(true);
  });

  /**
   * "Catalase verifies it for real before trusting it -- not just a path check." Pinned for
   * the path that needs no llama.cpp install: a nonexistent interpreter is rejected, and
   * the configured interpreter is left as it was.
   */
  test('a nonexistent interpreter path is rejected and not saved', async () => {
    const before = (await call(window, 'GET', '/system/inference-backend')).body.external_interpreter;
    test.skip(before !== null, 'an interpreter is already configured on this machine; not touching it');

    const res = await call(window, 'POST', '/system/inference-backend/interpreter', {
      interpreter_path: 'C:\\definitely\\not\\here\\python.exe',
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(String(res.body.error)).toMatch(/not\\here|No file found/i);
    expect((await call(window, 'GET', '/system/inference-backend')).body.external_interpreter).toBeNull();
  });

  /**
   * FIXED IN 1.0.9, kept as a regression test -- the verification's failure reason used to be
   * an internal error string rather than something a user could act on.
   *
   * The common case for this setting is pointing it at an ordinary Python that does NOT have
   * llama-cpp-python installed. Verification correctly rejects it, but has never said why.
   *
   *   1.0.0 - 1.0.5:  "Connection lost" (1.0.2 added the interpreter path in front of it)
   *   1.0.8:          "'C:\...\python.exe' does not behave like a Python interpreter
   *                    (no valid response received)."
   *
   * 1.0.8's wording was worse in one way: measured 2026-09-21 against a Python 3.10 that runs
   * `python -c "print(1)"` perfectly, the app told the user their working interpreter was not
   * a Python. The cause turned out to be packaging: a helper script the check depends on was
   * missing from the built installer, so the probe failed in a way indistinguishable from
   * "not a Python at all".
   *
   *   1.0.9, measured 2026-09-22 across all four interpreter kinds:
   *     real Python without the package  "llama_cpp not importable in this interpreter:
   *                                       No module named 'llama_cpp'"     <- the fix
   *     Microsoft Store python3.exe      "does not behave like a Python interpreter"  (correct)
   *     nonexistent path                 "No file found at ..."                        (correct)
   *     cmd.exe                          "does not behave like a Python interpreter"  (correct)
   */
  test('an interpreter without llama-cpp-python is rejected with a reason naming it', async ({}, testInfo) => {
    testInfo.setTimeout(180_000);
    const before = (await call(window, 'GET', '/system/inference-backend')).body.external_interpreter;
    test.skip(before !== null, 'an interpreter is already configured on this machine; not touching it');

    const candidates: string[] = (await call(window, 'GET', '/system/inference-backend/interpreter-candidates'))
      .body.candidates;
    test.skip(candidates.length === 0, 'no Python interpreter found on this machine');

    // Pick a candidate we can show lacks llama_cpp; if every one has it, this case cannot arise.
    const { execFileSync } = await import('node:child_process');
    const runs = (exe: string, args: string[]) => {
      try {
        execFileSync(exe, args, { stdio: 'ignore', timeout: 60_000 });
        return true;
      } catch {
        return false;
      }
    };
    // Must be a REAL interpreter that runs, and must NOT already have llama-cpp-python.
    // Picking any candidate is not good enough: Windows ships a
    // %LOCALAPPDATA%\Microsoft\WindowsApps\python3.exe Store alias that is not a Python at
    // all, and rejecting THAT is correct behaviour, not the bug this guard is about.
    const withoutLlama = candidates.find(
      (c) => runs(c, ['-c', 'print(1)']) && !runs(c, ['-c', 'import llama_cpp'])
    );
    test.skip(
      !withoutLlama,
      'no working Python without llama-cpp-python on this machine'
    );

    const res = await call(window, 'POST', '/system/inference-backend/interpreter', {
      interpreter_path: withoutLlama,
    });
    await testInfo.attach('verification-result', { body: JSON.stringify(res.body), contentType: 'application/json' });
    expect(res.body.ok).toBe(false);
    expect((await call(window, 'GET', '/system/inference-backend')).body.external_interpreter).toBeNull();
    expect(String(res.body.error), 'the reason should name the missing package').toMatch(/llama/i);
  });

  /**
   * The Zhipu fix: the pay-as-you-go key and the GLM Coding Plan key used to share one slot,
   * so saving either could silently break the other. Checked read-only (see header).
   */
  test('Zhipu pay-as-you-go and GLM Coding Plan are separate key slots', async () => {
    const keys = await window.evaluate(() => (window as any).catalase.settings.listKeys());
    expect(keys, 'listKeys should report a zhipu slot').toHaveProperty('zhipu');
    expect(keys, 'listKeys should report a separate zhipu_coding_plan slot').toHaveProperty('zhipu_coding_plan');

    const plans = await call(window, 'GET', '/coding-plans');
    const glm = plans.body.providers.find((p: any) => p.id === 'zhipu-coding-plan');
    expect(glm, 'the GLM Coding Plan provider should still be listed').toBeTruthy();
    expect(glm.settings_provider, 'the coding plan must read its own slot, not the pay-as-you-go one').toBe(
      'zhipu_coding_plan'
    );
  });
});
