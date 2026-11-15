# Catalase Style Guide

Visual language for the Catalase desktop app. Structurally still **neoPOP**
(hard geometry, high-contrast color, tactile offset shadows, adapted down
from CRED's mobile-card original for a dense IDE UI — see "Adaptation" below)
but the palette itself (2026-10) moved off CRED's purple/chartreuse to
crimson and gold, specific to catalase the enzyme rather than borrowed from
another brand: catalase is a heme protein concentrated in red blood cells,
built around an iron core, and purple had also become the de facto default
color of "this is an AI product" across the industry — a problem this app
didn't need to inherit.

Source of inspiration:
- https://uxplanet.org/thoughts-on-creds-ui-revamp-apr-2022-6d2b4dcfcfc6
- CRED neoPOP design system (elevation logic, hard shadows, 0px-radius
  geometry — the palette itself is no longer CRED's)

## Adaptation for an IDE (not a fintech app)

CRED's neoPOP is built for a handful of large, tappable mobile cards. Catalase
is a dense desktop IDE with hundreds of small interactive elements (file tree
rows, tabs, tiny icon buttons). Pure neoPOP (0 border-radius everywhere, thick
4px hard shadows on every button) would be loud and impractical at that
density. We take the **palette, elevation logic, and typography weight**
from neoPOP, and scale the **hard-shadow signature down** to primary actions
only (buttons, cards, the active tab) — small/dense elements (tree rows,
toggles) stay flat with a subtle border, so the UI doesn't vibrate.

## Color tokens

### Dark theme (default)

| Token | Value | Use |
|---|---|---|
| `--bg` | `#0d0d0d` | App background (Pop Black) |
| `--bg-raised` | `#151515` | Panels, overlays |
| `--bg-input` | `#1a1a1a` | Inputs, chips |
| `--bg-hover` | `#202020` | Row hover |
| `--bg-hover-strong` | `#292929` | Button hover |
| `--bg-row-alt` | `#131313` | Alternating rows |
| `--border` | `#2a2a2a` | Decorative hairline. 1.35:1 — below the WCAG 1.4.11 3:1 non-text floor by design; never the sole affordance for anything meaningful (see `--border-strong`) |
| `--border-strong` | `#707070` (was `#3d3d3d`, 1.79:1 — failed its own 3:1 floor) | Inputs, card edges, anything the boundary itself must communicate. 3.9:1 on `--bg`, 3.5:1 on `--bg-input` |
| `--border-subtle` | `#1f1f1f` | Faint separators (decorative, same rule as `--border`) |
| `--text` | `#e8e8e8` | Body text. 15.9:1 on `--bg` |
| `--text-bright` | `#ffffff` | Headings, active state. 19.4:1 |
| `--text-muted` | `#a3a3a3` | Secondary text. 7.7:1 |
| `--text-dim` | `#959595` (was `#7a7a7a`, 4.05:1 on `--bg-input` — failed AA there) | Tertiary/labels. 6.5:1 on `--bg`, 5.8:1 on `--bg-input` |
| `--text-faint` | `#6e6e6e` (was `#565656`, 2.65:1 — unreadable) | Timestamps, disabled content. WCAG-exempt for disabled state, but timestamps are real content people read — raised to 3.8:1 so it actually is |
| `--accent` | `#dc3340` (was `#e23744`, 4.32:1 white-on-it — just under the 4.5:1 AA floor for button labels) | Crimson — buttons, active tab, selection chrome. 4.57:1 white-on-it. NEVER as text on dark — use `--accent-soft` |
| `--accent-text` | `#ffffff` | Text on accent |
| `--accent-soft` | `#ff9ba0` | Links, soft-accent text, the three spots that used to read `--accent` directly as text color (9.7:1 on Pop Black) |
| `--accent-soft-hover` | `#ffb3b7` | Link hover |
| `--brand` | `#ffb020` | Amber — rare, high-energy highlight (active agent, live indicator). Stands in for the iron at the enzyme's active site |
| `--danger` | `#ff4d4d` | Errors |
| `--danger-bright` | `#ff6b6b` | Error emphasis |
| `--success` | `#3ddc84` | Success |
| `--warning` | `#ff8744` | Orange Sunshine — warnings |
| `--shadow-hard` | `#000000` | Offset hard-shadow color (dark theme) |

### Light theme

| Token | Value | Notes |
|---|---|---|
| `--bg` | `#faf9f7` | |
| `--bg-raised` / `--bg-input` | `#ffffff` | |
| `--border` | `#e4e2de` | Decorative hairline, 1.23:1 — same non-text exemption as dark |
| `--border-strong` | `#8a8680` (was `#cfccc6`, 1.52:1 — failed 3:1) | 3.4:1 on `--bg`, 3.6:1 on `--bg-raised`/`--bg-input` |
| `--text` | `#151515` | 17.4:1 |
| `--text-bright` | `#000000` | |
| `--text-muted` | `#5c5a56` | 6.5:1 |
| `--text-dim` | `#6b6862` (was `#78756f`, 4.36:1 — marginal) | 5.3:1 |
| `--text-faint` | `#817d75` (was `#99968f`, 2.81:1 — unreadable) | 3.9:1 |
| `--accent` | `#c81f30` (deepened from the dark theme's crimson for AA on paper) | 5.4:1 |
| `--accent-text` | `#ffffff` | |
| `--brand` | `#a67c00` (amber, deepened for AA on paper — the previous light-theme olive measured only 2.14:1 as a flat fill despite its own "darkened for contrast" note; this value actually clears it) | 4.5:1 (icon-fill use) |
| `--shadow-hard` | `#000000` at low opacity | |

High Contrast theme keeps its existing pure black/white/cyan WCAG mapping unchanged.

**Contrast is checked, not just documented.** `apps/desktop/scripts/check-contrast.js`
recomputes WCAG 2.1 ratios directly from this file's `:root` and
`[data-theme="vs"]` blocks and fails CI if a checked token pair drops below
its floor — the six corrections above were only caught by someone measuring
them after the fact, and the next bad edit shouldn't need a repeat of that.
It checks the token pairs that have actually been text/boundary roles, not
every token against every surface it could theoretically land on; add a pair
when a token takes on that role, not ahead of time.

## Typography

- **UI font:** `Inter, -apple-system, "Segoe UI", sans-serif` — replaces the
  bare `-apple-system, sans-serif` stack (Inter renders consistently on
  Windows, where `-apple-system` silently falls through to a default UI font).
- **Monospace (editor, code chips):** unchanged — Monaco supplies its own font stack.
- **Weights:** body 400–500; panel titles / button labels 600; headings 700–800
  (neoPOP leans heavy for numerals and titles — applied here to panel titles
  and primary buttons only, not body text, to keep density readable).
- **Letter-spacing:** panel titles/uppercase labels keep `0.03–0.05em` tracking
  (already used across the app) — this is a neoPOP-compatible convention, kept as-is.

## Geometry & elevation

- **Border radius:** small controls (buttons, chips, inputs) use `6px`
  (softer than neoPOP's literal 0px — a 0-radius button reads as broken/
  unstyled at 12px-tall dense IDE scale, not as intentional). Large
  surfaces (panels, overlay cards, modals) use `10px`. Pills (tags, badges)
  keep full radius.
- **Hard shadow signature:** primary buttons and the active tab/card get a
  neoPOP-style **flat offset shadow**, no blur: `3px 3px 0 var(--shadow-hard)`
  at rest, shifting to `1px 1px 0` + 2px translate on `:active` (press-down
  feel). This replaces soft `box-shadow` blur on primary CTAs only.
- **Secondary/tertiary controls** (tree rows, tab close buttons, toggles)
  stay flat — a 1px border, no shadow — to avoid visual noise at high
  element density.

## Iconography

Replace emoji-glyph buttons (📄+, 📁+, ⚙, 🛒, 🕑, 🧑‍💻, ⇄) with a single
consistent **inline SVG icon set** (stroke-based, 1.5px stroke, 16–18px
viewbox, currentColor fill) so icons re-theme automatically via `color` and
render identically across OSes (emoji glyphs vary by OS font and looked
dated/inconsistent). Icons live inline as a small sprite/module
(`renderer/src/icons.js`) rather than external font/icon-library files, to
keep the app's zero-external-asset-dependency model.

## Motion

Keep existing transition durations (0.15–0.2s ease) — neoPOP's press/offset
shadow effect above reuses this timing, no new motion system needed.
