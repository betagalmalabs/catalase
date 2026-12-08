import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';
import { ensureSharedBackend, waitForBackendReady } from '../fixtures/backend';

/**
 * B13 — `GET /system/inference-backend` returns 500, taking Settings' whole "Local inference
 * backend" section down with it. New in 1.0.26; 1.0.22 answers the same request 200.
 *
 * MEASURED, against a healthy version-matched 1.0.26 backend (`/health` → 200,
 * `{"status":"ok","version":"1.0.26"}`), 3 of 3 attempts:
 *
 *   GET /system/inference-backend                      -> 500, empty body
 *   GET /system/inference-backend/interpreter-candidates -> 200  (the sibling route is fine)
 *
 * and against the 1.0.22 backend binary, same request, same machine:
 *
 *   GET /system/inference-backend -> 200
 *   {"available_in_process":false,"is_frozen_build":true,"external_interpreter":null,
 *    "usable":false,"llamacpp_available":false,"recommended_backend":"ollama",
 *    "recommended_quantization":"Q6_K","hardware":{"total_ram_gb":23.79,…}}
 *
 * ROOT CAUSE, from the backend's own traceback on stderr:
 *
 *   main.py:326           get_inference_backend_status
 *   llamacpp_client.py:136 is_available
 *     import llama_cpp -> llama_cpp/llama_cpp.py:43
 *       -> _ctypes_extensions.py:58 load_shared_library -> os.add_dll_directory
 *   FileNotFoundError: [WinError 3] The system cannot find the path specified:
 *     '…\\_MEI000041842\\llama_cpp\\lib'
 *
 * `is_available()` probes for llama.cpp by importing it and treating a failed import as
 * "not available". That works when the package is absent, which is what 1.0.22 shipped.
 * 1.0.26 bundles the `llama_cpp` PYTHON package into the PyInstaller onefile but not its
 * compiled `llama_cpp/lib/` shared libraries, so the import no longer raises `ImportError`
 * — it raises `FileNotFoundError` out of `os.add_dll_directory`, which the probe does not
 * catch, and the route 500s.
 *
 * So the availability check is broken by the build change rather than by the feature: the
 * one state it cannot survive is the one this build creates, a half-bundled llama.cpp.
 *
 * FIXED IN 1.0.27, and undocumented. `GET /system/inference-backend` now answers 200 on the
 * same machine, and both tests below pass. The release notes do not mention it at all - their
 * "Known Limitations" section says "Same as 1.0.26".
 *
 * What fixed it was almost certainly the build change, not a code change to the probe:
 * 1.0.27 reverts the backend to the 1.0.22 dependency set (ai-backend.exe back to 149.6MB
 * from 403.7MB), so the half-bundled `llama_cpp` package is simply gone and
 * `is_available()`'s `except ImportError` is reachable again. That makes this a fix that
 * could be undone by a future dependency change without anyone touching the handler, which
 * is exactly why both tests are kept as live regression guards rather than deleted.
 *
 * The @known-bug tags are therefore dropped (see README, "Known-bug guards").
 */

interface Probe {
  status: number;
  body: unknown;
}

async function call(window: Page, path: string): Promise<Probe> {
  return window.evaluate(async (p) => {
    const res = await fetch(`http://127.0.0.1:7432${p}`);
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: res.status, body: text };
    }
  }, path);
}

test.beforeEach(async ({}, testInfo) => {
  testInfo.setTimeout(300_000);
  await ensureSharedBackend();
});

test('GET /system/inference-backend reports local-inference status', async ({}, testInfo) => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    // The app replaces a leftover backend, so wait for ITS backend before calling it directly.
    await waitForBackendReady(window);

    // The sibling route is probed first, and deliberately: it proves the backend is up and
    // serving this very route prefix, so a 500 on the status route cannot be dismissed as
    // "the backend wasn't ready". Without this, the failure is ambiguous.
    const candidates = await call(window, '/system/inference-backend/interpreter-candidates');
    expect(
      candidates.status,
      'precondition: the backend should be serving the inference-backend route prefix'
    ).toBe(200);

    const status = await call(window, '/system/inference-backend');
    testInfo.annotations.push({
      type: 'measured',
      description: `interpreter-candidates=${candidates.status}, inference-backend=${status.status}, body=${JSON.stringify(status.body).slice(0, 200)}`,
    });

    expect(
      status.status,
      'GET /system/inference-backend should report local-inference status, not 500 — ' +
        'llamacpp_client.is_available() catches ImportError but 1.0.26 bundles the llama_cpp ' +
        'package without its native lib/, so the import raises FileNotFoundError instead'
    ).toBe(200);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The user-visible half. This is what the defect actually costs: both the feature summary
 * and the user guide tell users that "Settings → Local inference backend explains what
 * llama.cpp is for and lets you set it up", with a one-click Install button. With the route
 * 500ing, the section renders a connectivity error instead and the documented setup path is
 * unreachable — on a backend that is demonstrably up and answering everything else.
 */
test('Settings shows the llama.cpp section rather than a backend error', async ({}, testInfo) => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await waitForBackendReady(window);
    const settings = new SettingsPanel(window);
    // Not the toolbar button: B14 parks #zen-exit-btn over the toolbar's right-hand end
    // and it swallows the click. See SettingsPanel.openForTest.
    await settings.openForTest();
    await expect(settings.panel).toBeVisible({ timeout: 20_000 });
    // 0.0.1-alpha made the sections collapsible and remembers which were closed, so a
    // section the user (or an earlier test) collapsed is genuinely hidden. Expand it first,
    // or this test fails on visibility for a reason unrelated to B13.
    await settings.expandSection('Local inference backend');

    const body = window.locator('#inference-backend-body');
    await expect(body).toBeVisible({ timeout: 20_000 });
    // Let it settle past its own loading state before reading it.
    await expect(body).not.toContainText('Checking hardware', { timeout: 60_000 });

    const rendered = (await body.innerText()).trim();
    testInfo.annotations.push({
      type: 'measured',
      description: `#inference-backend-body: ${JSON.stringify(rendered.slice(0, 160))}`,
    });

    expect(
      rendered,
      'the Local inference backend section should explain llama.cpp, not report that the ' +
        'backend is unreachable (B13: GET /system/inference-backend 500s)'
    ).not.toMatch(/could not reach the backend/i);
    await expect(body, 'the section should explain what llama.cpp is for').toContainText(/llama/i);
  } finally {
    await closeCatalaseWithin(app);
  }
});
