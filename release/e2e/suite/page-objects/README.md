# Page objects — status

Selectors come from real DOM/ARIA dumps of the running app, never guesses. For 0.0.4 they
were cross-checked two ways: read out of the unpacked renderer bundle
(`resources/app.asar` → `renderer/dist/assets/index-*.js`) and then confirmed against a
live DOM dump. Where the two disagreed, the live app won — see the note on the git panel
below.

Updated for app **0.0.4** (2026-09-09). Anything marked (0.0.1) has not needed changes.

## Panels

- **`ChatPanel.ts`** (0.0.1) — ask input, send, Agent mode checkbox, help-kind combobox,
  permission-mode combobox, budget text, connected status, settings/marketplace, session
  resume/dismiss, generic alert locator. Documented caveat: two unnamed "Dismiss" buttons
  exist with no distinguishing accessible name, resolved by DOM order
  (`.first()`/`.last()`). 0.0.4 adds chat attachments, an effort-level select and a
  context-usage meter that this class does NOT cover yet.
- **`WorkspacePanel.ts`** (0.0.1) — Open Folder button, editor. Open Folder triggers a
  native OS dialog outside the web DOM, handled via
  `fixtures/electron-app.ts#stubOpenFolderDialog()`.
- **`SourceControlPanel.ts`** — **rewritten for 0.0.4.** 0.0.1 only had a commit message
  box, Generate and Commit. 0.0.4 adds per-file Stage/Unstage/Discard (each row button now
  has a real `title`, so selectors no longer guess by DOM order), a branch switcher, a
  side-by-side diff overlay with "Explain this diff", a refresh button and a status line.
  Carries four documented bugs in its class comment — read it before writing git tests,
  especially `refresh()`, which most tests need because the panel does not populate on
  folder-open.
- **`AgentActivityPanel.ts`** (0.0.1) — scheduled jobs list, VCM Snapshot item,
  Resume/Dismiss.
- **`OnboardingModal.ts`** (0.0.1) — first-run modal. Its overlay intercepts pointer
  events app-wide, so every test calls `dismissIfPresent()` first.
- **`SettingsPanel.ts`** — **new in 0.0.4.** Editor/privacy/budget preference controls
  (`#pref-*`), the in-app Ollama section (status, model list, pull input/button) and the
  Claude Code CLI section.
- **`TerminalPanel.ts`** — **new in 0.0.4.** xterm screen, the
  `⚠ Waiting for input: "…"` prompt-detection banner, and a guard locator for the 0.0.1
  shell-spawn failure text.
- **`SessionHistoryPanel.ts`** — **new in 0.0.4.** The "🕑 Conversations" overlay. Written
  from the bundle; **no spec uses it yet**, so treat its selectors as unconfirmed against
  a live run until one does.

## Overlay gotcha

`#settings-overlay`, `#marketplace-overlay`, `#session-history-overlay` and
`#agent-office-overlay` are always-present host elements. The `hidden` attribute lives on
the `*-panel` child inside each. Assert visibility on `#…-panel`, never on `#…-overlay` —
a `toBeHidden()` against the overlay always fails.

## Git panel markup, as of 0.0.4

Confirmed live rather than inferred:

```html
<li class="git-file-entry">
  <span class="git-file-name" title="README.txt">README.txt</span>
  <span class="git-file-actions">
    <button title="Stage">+</button>
    <button title="Discard changes">↺</button>
  </span>
</li>
```

Staged rows carry a `title="Unstage"` button instead. The diff overlay is a **side-by-side
Monaco diff editor**: two `.view-lines` layers, original left, modified right — assert
against the overlay as a whole rather than picking a pane by index.
