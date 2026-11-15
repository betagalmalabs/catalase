// Catalase — CSS token contrast check.
//
// WHY: three different text/border tokens shipped below WCAG floor for an
// unknown length of time before an external design review caught them
// (text-dim 4.05:1 on --bg-input, text-faint 2.65:1, border-strong 1.79:1 —
// see docs/STYLE_GUIDE.md's "was ... failed" notes). Nothing had ever
// measured them; a future token edit could just as easily reintroduce the
// same failure. This script is the minimum fix for that: it recomputes
// WCAG 2.1 contrast ratios straight from apps/desktop/renderer/index.html's
// own :root and [data-theme="vs"] blocks and fails the build if a checked
// pair drops below its floor.
//
// Deliberately NOT here: a token taxonomy rewrite, a stylelint rule banning
// raw hex, a Figma sync, or checking every token against every surface it
// could theoretically appear on. PAIRS below covers the tokens that have
// actually failed before, plus the other text/border tokens in active use —
// add a pair when a new token takes on a text or meaningful-boundary role,
// not preemptively.
//
// Usage: node scripts/check-contrast.js
const fs = require('node:fs');
const path = require('node:path');

const INDEX_HTML = path.join(__dirname, '..', 'renderer', 'index.html');

function hexToLinear(c) {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function relLuminance(hex) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return 0.2126 * hexToLinear(r) + 0.7152 * hexToLinear(g) + 0.0722 * hexToLinear(b);
}

function contrast(hexA, hexB) {
  const la = relLuminance(hexA);
  const lb = relLuminance(hexB);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

// Pulls every "--token: #rrggbb" declaration out of one CSS block of text.
// Multiple tokens on one line (the house style in index.html) are fine since
// this just scans for the pattern, not line boundaries.
function normalizeHex(hex) {
  // #fff -> #ffffff; the 6-digit form passes through unchanged.
  if (hex.length === 4) {
    return `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  return hex;
}

function parseTokens(blockText) {
  const tokens = {};
  const re = /--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6})\b/g;
  let m;
  while ((m = re.exec(blockText))) tokens[m[1]] = normalizeHex(m[2].toLowerCase());
  return tokens;
}

function extractBlock(css, selectorRe) {
  const start = css.search(selectorRe);
  if (start === -1) return null;
  const braceStart = css.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(braceStart + 1, i);
    }
  }
  return null;
}

// [tokenName, backgroundTokenName, floor, why]
const PAIRS = [
  ['text', 'bg', 4.5, 'body text'],
  ['text-bright', 'bg', 4.5, 'headings/active state'],
  ['text-muted', 'bg', 4.5, 'secondary text'],
  ['text-dim', 'bg', 4.5, 'tertiary/labels'],
  ['text-dim', 'bg-input', 4.5, 'tertiary/labels on form fields -- the pair that actually failed before'],
  ['text-faint', 'bg', 3.0, 'timestamps/disabled -- WCAG-exempt for disabled, but real timestamps read this too'],
  ['border-strong', 'bg', 3.0, 'meaningful boundaries (WCAG 1.4.11 non-text)'],
  ['border-strong', 'bg-input', 3.0, 'meaningful boundaries on form fields'],
  ['accent-text', 'accent', 4.5, 'button label on the accent color'],
  ['accent-soft', 'bg', 4.5, 'links/soft-accent text'],
  ['brand-text', 'brand', 4.5, 'text on brand-colored chips'],
];

function checkTheme(name, tokens, pairs) {
  const problems = [];
  for (const [fg, bg, floor, why] of pairs) {
    const fgHex = tokens[fg];
    const bgHex = tokens[bg];
    if (!fgHex || !bgHex) {
      problems.push(`[${name}] --${fg} or --${bg} not found (checking ${why})`);
      continue;
    }
    const ratio = contrast(fgHex, bgHex);
    if (ratio < floor) {
      problems.push(`[${name}] --${fg} (${fgHex}) on --${bg} (${bgHex}) = ${ratio.toFixed(2)}:1, below ${floor}:1 (${why})`);
    }
  }
  return problems;
}

function check() {
  const css = fs.readFileSync(INDEX_HTML, 'utf8');
  const darkBlock = extractBlock(css, /:root\s*\{/);
  const lightBlock = extractBlock(css, /body\[data-theme="vs"\]\s*\{/);
  if (!darkBlock) return { problems: ['Could not find the :root token block in renderer/index.html'] };
  if (!lightBlock) return { problems: ['Could not find the body[data-theme="vs"] token block in renderer/index.html'] };

  const dark = parseTokens(darkBlock);
  // The light theme only overrides what changes; anything it doesn't
  // redefine is inherited from :root at runtime, so fall back the same way.
  const light = { ...dark, ...parseTokens(lightBlock) };

  return {
    problems: [...checkTheme('dark', dark, PAIRS), ...checkTheme('light (vs)', light, PAIRS)],
  };
}

if (require.main === module) {
  const { problems } = check();
  if (problems.length) {
    for (const p of problems) console.error(`[check-contrast] ${p}`);
    console.error(`[check-contrast] ${problems.length} pair(s) below their WCAG floor.`);
    process.exit(1);
  }
  console.log('[check-contrast] OK: all checked token pairs clear their WCAG floor.');
}

module.exports = { check, contrast, relLuminance, PAIRS };
