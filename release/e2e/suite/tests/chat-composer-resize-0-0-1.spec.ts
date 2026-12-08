import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * 0.0.1-alpha's resizable chat message box.
 *
 * Release notes: "The chat message box is now a clearly bordered card that you can resize
 * by dragging its top edge or corners."
 * User guide: "Drag its top edge or its corners to make it taller or shorter, press the
 * Up/Down arrow keys while the edge is focused to nudge it, or double-click the edge to
 * reset it. Catalase remembers the height."
 *
 * Four separable claims, and the guide is the only place three of them appear at all:
 *   1. dragging the top edge changes the height
 *   2. Up/Down arrows nudge it while the grip is focused
 *   3. double-clicking the edge resets it
 *   4. the height survives a restart
 *
 * The grip is `#chat-input-grip` (role="separator", tabindex="0"). The height is persisted
 * under localStorage `catalase.chatInputHeight`, clamped in the renderer to
 *   min 32px  and  max = Math.max(120, floor(chatPanel.clientHeight * 0.6))
 * so this asserts a DIRECTION of change plus the clamp, never an exact pixel count -- an
 * exact-pixel assertion would encode this window size and break on any other.
 *
 * Height is read from the TEXTAREA, which is what the renderer actually sizes
 * (I.style.height in the bundle), rather than from the form card around it: the card also
 * contains the toolbar row, so its height moves for reasons unrelated to this feature.
 */

const STORAGE_KEY = 'catalase.chatInputHeight';
const MIN_HEIGHT = 32;

test.describe('chat message box resize (0.0.1-alpha)', () => {
  /**
   * The height is persisted, so without this a test inherits whatever the previous one
   * left behind, and these tests are ordered such that the previous one leaves the box at
   * its MAXIMUM. That bit twice on this file's first runs: "drag the top edge upwards
   * should make the box taller" and "ArrowUp should make the box taller" both failed with
   * received === expected === 357, which is the clamp ceiling -- the box could not get
   * taller because it was already as tall as it is allowed to be.
   *
   * Clearing the key is not enough on its own. The renderer reads it into its height
   * variable once at startup, so removing it afterwards changes nothing about what is
   * currently on screen. The reload is the part that matters: it makes the renderer
   * re-read the (now absent) key and fall back to its natural height.
   */
  async function resetPersistedHeight(window: Page): Promise<void> {
    await window.evaluate((k) => localStorage.removeItem(k), STORAGE_KEY);
    await window.reload();
    await window.waitForTimeout(2_000);
    await new OnboardingModal(window).dismissIfPresent();
    await waitForChatReady(window);
  }

  /**
   * The chat panel is inert until the backend is up (a 0.0.1-alpha feature: the composer,
   * grip included, is covered by #chat-panel while the status reads "Starting the AI
   * backend..."). A cold start takes ~21 s, so a drag or focus before "Connected" lands on
   * the panel, not the grip. Wait for it, as a user would have to.
   */
  async function waitForChatReady(window: Page): Promise<void> {
    await expect(window.locator('#chat-status').filter({ hasText: /connected/i })).toBeVisible({ timeout: 90_000 });
  }

  test('dragging the top edge makes the message box taller, and the height persists', async ({}, testInfo) => {
    testInfo.setTimeout(240_000);
    const first = await launchCatalase();
    let draggedHeight = 0;
    try {
      await new OnboardingModal(first.window).dismissIfPresent();
      await resetPersistedHeight(first.window);
      const grip = first.window.locator('#chat-input-grip');
      await expect(grip, 'the resize grip should exist on the composer').toBeVisible();

      const before = await textareaHeight(first.window);
      expect(before, 'the composer should have a measurable height to begin with').toBeGreaterThan(0);

      // Drag the top edge UP by 90px, which must make the box TALLER: the card grows
      // upwards because it is anchored to the bottom of the panel.
      const box = await grip.boundingBox();
      expect(box, 'the grip must have a layout box to drag').not.toBeNull();
      const cx = box!.x + box!.width / 2;
      const cy = box!.y + box!.height / 2;
      await first.window.mouse.move(cx, cy);
      await first.window.mouse.down();
      await first.window.mouse.move(cx, cy - 45, { steps: 8 });
      await first.window.mouse.move(cx, cy - 90, { steps: 8 });
      await first.window.mouse.up();
      await first.window.waitForTimeout(600);

      draggedHeight = await textareaHeight(first.window);
      testInfo.annotations.push({ type: 'measured', description: `height ${before} -> ${draggedHeight} after a 90px upward drag` });
      expect(draggedHeight, 'dragging the top edge upwards should make the message box taller').toBeGreaterThan(before + 20);

      const stored = await first.window.evaluate((k) => localStorage.getItem(k), STORAGE_KEY);
      expect(Number(stored), 'the dragged height should be persisted').toBeGreaterThan(before);
    } finally {
      await closeCatalaseWithin(first.app);
    }

    // Claim 4: a restart keeps it. Same user-data directory, so localStorage carries over.
    const second = await launchCatalase();
    try {
      await new OnboardingModal(second.window).dismissIfPresent();
      await expect(second.window.locator('#chat-input-grip')).toBeVisible();
      await second.window.waitForTimeout(1_500);
      const restored = await textareaHeight(second.window);
      testInfo.annotations.push({ type: 'measured', description: `height after restart: ${restored} (was ${draggedHeight})` });
      expect(
        Math.abs(restored - draggedHeight),
        `the message box height should survive a restart (was ${draggedHeight}, came back ${restored})`
      ).toBeLessThanOrEqual(4);
    } finally {
      await closeCatalaseWithin(second.app);
    }
  });

  test('Up and Down arrows nudge the height while the grip is focused', async ({}, testInfo) => {
    testInfo.setTimeout(180_000);
    const { app, window } = await launchCatalase();
    try {
      await new OnboardingModal(window).dismissIfPresent();
      await resetPersistedHeight(window);
      const grip = window.locator('#chat-input-grip');
      await expect(grip).toBeVisible();

      await grip.focus();
      expect(
        await window.evaluate(() => document.activeElement?.id ?? null),
        'the grip is tabindex="0" and should take focus'
      ).toBe('chat-input-grip');

      const before = await textareaHeight(window);
      for (let i = 0; i < 6; i++) await window.keyboard.press('ArrowUp');
      await window.waitForTimeout(400);
      const afterUp = await textareaHeight(window);

      for (let i = 0; i < 6; i++) await window.keyboard.press('ArrowDown');
      await window.waitForTimeout(400);
      const afterDown = await textareaHeight(window);

      testInfo.annotations.push({ type: 'measured', description: `${before} -> ArrowUp x6 -> ${afterUp} -> ArrowDown x6 -> ${afterDown}` });
      expect(afterUp, 'ArrowUp should make the box taller').toBeGreaterThan(before);
      expect(afterDown, 'ArrowDown should bring it back down again').toBeLessThan(afterUp);
    } finally {
      await closeCatalaseWithin(app);
    }
  });

  test('double-clicking the grip resets the height, and the clamp holds at both ends', async ({}, testInfo) => {
    testInfo.setTimeout(180_000);
    const { app, window } = await launchCatalase();
    try {
      await new OnboardingModal(window).dismissIfPresent();
      await resetPersistedHeight(window);
      const grip = window.locator('#chat-input-grip');
      await expect(grip).toBeVisible();

      const natural = await textareaHeight(window);

      // Make it clearly non-default first, so a reset is observable.
      await grip.focus();
      for (let i = 0; i < 10; i++) await window.keyboard.press('ArrowUp');
      await window.waitForTimeout(400);
      const enlarged = await textareaHeight(window);
      expect(enlarged, 'precondition: the box is now taller than its natural height').toBeGreaterThan(natural);

      await grip.dblclick();
      await window.waitForTimeout(600);
      const afterReset = await textareaHeight(window);
      testInfo.annotations.push({ type: 'measured', description: `natural ${natural}, enlarged ${enlarged}, after double-click ${afterReset}` });
      expect(afterReset, 'double-clicking the grip should reset the height').toBeLessThan(enlarged);

      // The lower clamp: drag far past the bottom and the box must not collapse or invert.
      const box = await grip.boundingBox();
      const cx = box!.x + box!.width / 2;
      const cy = box!.y + box!.height / 2;
      await window.mouse.move(cx, cy);
      await window.mouse.down();
      await window.mouse.move(cx, cy + 600, { steps: 10 });
      await window.mouse.up();
      await window.waitForTimeout(500);
      const collapsed = await textareaHeight(window);
      testInfo.annotations.push({ type: 'measured', description: `after a 600px downward drag: ${collapsed}` });
      expect(collapsed, `the height must stay at or above the ${MIN_HEIGHT}px floor`).toBeGreaterThanOrEqual(MIN_HEIGHT - 1);

      // The upper clamp. The renderer caps at Math.max(120, floor(n.clientHeight * 0.6)),
      // but `n` is the composer's own container, not a selector this black-box test can
      // identify with confidence -- measuring `.chat-panel` instead put the cap 10px low
      // and failed this assertion on a clamp that was in fact working exactly right
      // (357 === floor(595 * 0.6)). So assert the PROPERTY rather than the formula:
      // dragging past the top twice must converge on the same height, and that height must
      // still leave the rest of the chat panel on screen.
      const dragToTop = async (): Promise<number> => {
        const b = await grip.boundingBox();
        await window.mouse.move(b!.x + b!.width / 2, b!.y + b!.height / 2);
        await window.mouse.down();
        await window.mouse.move(b!.x + b!.width / 2, 0, { steps: 12 });
        await window.mouse.up();
        await window.waitForTimeout(500);
        return textareaHeight(window);
      };
      const maxedOnce = await dragToTop();
      const maxedTwice = await dragToTop();
      const panelHeight = await window.evaluate(() => {
        const panel = document.querySelector('.chat-panel') as HTMLElement | null;
        return panel?.clientHeight ?? 0;
      });
      testInfo.annotations.push({
        type: 'measured',
        description: `drag-to-top: ${maxedOnce} then ${maxedTwice}; chat panel is ${panelHeight}px`,
      });
      expect(maxedTwice, 'a second drag past the top must not grow the box further - it is clamped').toBeLessThanOrEqual(maxedOnce + 2);
      expect(maxedTwice, 'the composer must not take the whole chat panel').toBeLessThan(panelHeight);
      expect(maxedTwice, 'the clamp should still leave a usable composer').toBeGreaterThan(natural);
    } finally {
      await closeCatalaseWithin(app);
    }
  });
});

/** Height of the composer TEXTAREA, which is the element the renderer sizes. */
async function textareaHeight(window: Page): Promise<number> {
  return window.evaluate(() => {
    const form = document.getElementById('chat-form');
    const ta = form?.querySelector('textarea') as HTMLElement | null;
    if (!ta) return 0;
    return Math.round(ta.getBoundingClientRect().height);
  });
}
