import type { Page } from '@playwright/test';

/**
 * First-run "Welcome to Catalase" modal. Appeared on a Playwright-launched instance even
 * though it didn't appear during earlier manual/automated runs — profile- or
 * state-dependent (see documents/Findings.md). Its overlay intercepts pointer events for
 * the rest of the app, so every test must dismiss it first, defensively (it may not
 * appear at all).
 */
export class OnboardingModal {
  constructor(private readonly window: Page) {}

  get skipButton() {
    return this.window.getByRole('button', { name: 'Skip' });
  }

  get startUsingButton() {
    return this.window.getByRole('button', { name: 'Start using Catalase' });
  }

  get noModelsBadge() {
    return this.window.getByText('no models');
  }

  /**
   * The first-run "Local models: <state>" banner (1.0.0-alpha.1). It is `position: fixed` just
   * under the title bar and appears once the backend has reported local-model status, on any
   * machine without a working Ollama or llama.cpp (every CI runner). Left open it can sit over
   * what a test is about to click, so it is dismissed along with the welcome modal.
   */
  get localModelsBanner() {
    return this.window.locator('.ollama-banner:not([hidden])');
  }

  async dismissIfPresent(): Promise<void> {
    const skip = this.skipButton;
    try {
      await skip.waitFor({ state: 'visible', timeout: 3000 });
      await skip.click();
    } catch {
      // Not present — nothing to dismiss.
    }
    try {
      await this.localModelsBanner.waitFor({ state: 'visible', timeout: 2500 });
      await this.window.locator('.ollama-banner-dismiss').click({ timeout: 2000 });
    } catch {
      // No banner (Ollama or llama.cpp is usable here), or it was already dismissed.
    }
  }
}
