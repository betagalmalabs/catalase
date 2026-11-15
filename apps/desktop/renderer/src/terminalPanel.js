// Catalase — Integrated Terminal (Phase 1).
// Wires xterm.js (render) to node-pty (spawn, in the main process) via the
// terminal:* IPC channels exposed in main/preload.js. Addresses the spec's
// #1-cited competitor failure mode: Cursor's terminal hangs on interactive
// prompts (Y/N, credential prompts) — real-time bidirectional streaming
// through node-pty avoids that class of bug entirely.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

// Terminal color themes matching the app's CSS-variable palettes (see
// docs/STYLE_GUIDE.md) -- xterm.js paints via <canvas>, not CSS, so it can't
// pick up var(--bg) etc. automatically the way every other panel does; it
// needs its own explicit theme object kept in sync with the app theme.
const XTERM_THEMES = {
  dark: { background: '#0d0d0d', foreground: '#e8e8e8', cursor: '#dc3340', selectionBackground: '#3d3d3d' },
  vs: { background: '#ffffff', foreground: '#151515', cursor: '#c81f30', selectionBackground: '#cfccc6' },
  'hc-black': { background: '#000000', foreground: '#ffffff', cursor: '#1aebff', selectionBackground: '#6fc3df' },
};

export function xtermThemeFor(appThemeId) {
  return XTERM_THEMES[appThemeId] || XTERM_THEMES.dark;
}

export async function createTerminalPanel(container) {
  const wrapperEl = document.createElement('div');
  wrapperEl.className = 'terminal-wrapper';
  const titleEl = document.createElement('div');
  titleEl.className = 'panel-title';
  titleEl.textContent = 'Terminal';
  const promptBannerEl = document.createElement('div');
  promptBannerEl.className = 'terminal-prompt-banner';
  promptBannerEl.hidden = true;
  const xtermHostEl = document.createElement('div');
  xtermHostEl.className = 'terminal-xterm-host';
  wrapperEl.appendChild(titleEl);
  wrapperEl.appendChild(promptBannerEl);
  wrapperEl.appendChild(xtermHostEl);
  container.appendChild(wrapperEl);

  const term = new Terminal({
    theme: xtermThemeFor(document.body.dataset.theme),
    fontSize: 13,
    cursorBlink: true,
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(xtermHostEl);
  fitAddon.fit();

  try {
    await window.catalase.terminal.create({ cols: term.cols, rows: term.rows });
  } catch (err) {
    term.write(`\r\n[catalase] Failed to start a terminal: ${err.message}\r\n`);
    return { dispose: () => term.dispose() };
  }

  // @terminal reference (Claude Code VS Code extension parity gap: Claude
  // Code supports @terminal:name to pull a named terminal's output into a
  // prompt without copy-pasting). Catalase has exactly one terminal
  // instance, not multiple named tabs, so there's no "name" to disambiguate
  // -- this exposes the one terminal's recent output instead, which is the
  // real, useful part of the feature (referencing command output/error
  // logs without copy-paste) even though the ":name" addressing scheme
  // doesn't apply here. Bounded ring buffer, not the full scrollback: a
  // multi-thousand-line build log would blow past what's reasonable to
  // inline into a chat prompt.
  const MAX_BUFFER_CHARS = 8000;
  let outputBuffer = '';
  function stripAnsi(text) {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '');
  }

  const removeDataListener = window.catalase.terminal.onData((data) => {
    term.write(data);
    outputBuffer = (outputBuffer + stripAnsi(data)).slice(-MAX_BUFFER_CHARS);
  });

  const removeExitListener = window.catalase.terminal.onExit((code) => {
    term.write(`\r\n[process exited with code ${code}]\r\n`);
    promptBannerEl.hidden = true;
  });

  // Interactive-prompt detection (spec: addresses the "terminal hang"
  // failure mode) — main/promptDetector.js watches this PTY's output
  // server-side and tells the renderer when a running command looks
  // blocked waiting for input, distinctly from ordinary output so an
  // agent-driven command doesn't just silently hang.
  const removePromptListener = window.catalase.terminal.onPromptDetected((match) => {
    promptBannerEl.textContent = `⚠ Waiting for input: "${match.matchedText}"`;
    promptBannerEl.hidden = false;
  });

  // Dismissal is driven by the main process (terminal:promptResolved),
  // not a local xterm keystroke listener — terminal:write can also be
  // called programmatically (an AI agent forwarding a response to a
  // detected prompt, not just a human typing into the xterm widget
  // directly), and the banner needs to clear either way.
  const removePromptResolvedListener = window.catalase.terminal.onPromptResolved(() => {
    promptBannerEl.hidden = true;
  });

  term.onData((data) => {
    window.catalase.terminal.write(data);
  });

  const resizeObserver = new ResizeObserver(() => {
    fitAddon.fit();
    window.catalase.terminal.resize({ cols: term.cols, rows: term.rows });
  });
  resizeObserver.observe(xtermHostEl);

  return {
    dispose: () => {
      removeDataListener();
      removeExitListener();
      removePromptListener();
      removePromptResolvedListener();
      resizeObserver.disconnect();
      term.dispose();
    },
    getRecentOutput: () => outputBuffer,
  };
}
