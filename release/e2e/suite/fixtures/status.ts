/**
 * Status-line matchers, in one place because 1.0.2 rewrote every string in that line.
 *
 * 1.0.0 rendered a bare lowercase word ("connected" / "disconnected — retrying in 2s…").
 * 1.0.2 renders an emoji icon span plus a text span, with new wording per state:
 *
 *   connected     "✅ Connected"
 *   connecting    "🔌 Plugging in…"
 *   disconnected  "🔌⚡ Connection dropped — retrying…"
 *   stalled       "🪫 Backend's gone quiet — try restarting Catalase"
 *
 * Asserting exact text broke the readiness wait in every spec at once. These regexes match
 * both builds, so the suite can still be pointed at an older installer.
 *
 * \b matters in CONNECTED_TEXT: without it "disconnected" would match "connected".
 */
export const CONNECTED_TEXT = /\bconnected\b/i;

/**
 * How long to allow for "the chat socket is up" after a launch.
 *
 * WHY THIS IS A CONSTANT, AND WHY IT IS THIS BIG. Specs used to pick their own number, in a
 * range from 30s to 90s, chosen when the bundled backend was ~150MB. 1.0.26 shipped a 403MB
 * PyInstaller onefile that re-extracts on EVERY launch, with the app's own source putting the
 * normal cold start at ~37s. Two specs in this suite failed on 1.0.26 for that reason alone
 * — `session-history` timed out at 30s with the status line still reading "⏳ Starting the
 * AI backend…", which is the app working correctly and the test being impatient.
 *
 * 1.0.27 reverts the backend to 149MB, and the cost drops with it: measured over two
 * consecutive launches of the same install, 26.0s and 23.6s to backend-ready, extracting
 * 265.6MB per launch rather than 910MB. The constant is deliberately NOT retuned down to
 * match — see below.
 *
 * It is deliberately generous rather than tuned: this value must never be the thing a test
 * is really measuring. A spec that genuinely cares how long startup takes should measure and
 * report it (see `tests/backend-readiness-1-0-24.spec.ts`) rather than encode a budget here.
 */
export const CONNECT_TIMEOUT_MS = 120_000;

/**
 * Any state meaning "the socket is not currently up", across all builds tested so far.
 *
 * "Starting the AI backend" is 1.0.24's addition, and it is included here because it is a
 * genuine not-up state — but note what it means when it appears after the backend has DIED
 * rather than at launch: the app noticed, and is bringing it back. On 1.0.26 a hard kill
 * mid-session now produces "⏳ Starting the AI backend…" where earlier builds produced
 * "disconnected — retrying in 2s…", which was a dead end because nothing retried the thing
 * that needed retrying. The wording change is the visible half of real supervision, so a
 * regex that excluded it would be reporting an improvement as a regression.
 */
export const DISCONNECTED_TEXT =
  /disconnected|connection dropped|gone quiet|connection trouble|starting the ai backend/i;

/** 1.0.2's stalled state, the first wording that tells a user what to do about it. */
export const RESTART_ADVICE_TEXT = /restart|reopen|relaunch/i;

/**
 * "The turn is over", which is NOT the same as connected. After a turn 1.0.2 leaves the line
 * on its `done` state ("🏁 Done — model=… tier=… cost=$0.0000") rather than returning it to
 * "Connected", so a test waiting only for connected waits forever.
 */
export const TURN_IDLE_TEXT = /\bconnected\b|\bdone\b/i;
