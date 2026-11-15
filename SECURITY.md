# Security Policy

> **TODO before making this repo public:** replace every `[PLACEHOLDER]`
> below with real, live contact details. This file currently points at
> addresses/URLs that are not yet active, including `portal.catalase.dev`.

## Supported versions

Catalase is pre-1.0-public and ships frequent point releases. Only the
**latest released version** is supported with security fixes — there is no
long-term-support branch yet.

| Version | Supported |
|---|---|
| Latest release | ✅ |
| Anything older | ❌ |

## Reporting a vulnerability

**Do not open a public GitHub issue for a security vulnerability.** Issues
are public the moment they're filed, which gives anyone reading the repo a
working exploit before a fix ships.

Instead:

1. **Preferred:** use GitHub's private vulnerability reporting
   (this repo's **Security** tab → **Report a vulnerability**). This stays
   private between you and the maintainers until a fix is out.
2. **Fallback:** email `[PLACEHOLDER: security@catalase.dev]`.

Please include:
- A clear description of the issue and its impact.
- Steps to reproduce (a minimal repro is ideal).
- The Catalase version and OS you tested on (`Settings → About`, or
  `GET http://127.0.0.1:7432/health` for the backend's own version).

You should get an acknowledgment within **5 business days**. We'll keep you
updated as we investigate and fix, and credit you in the release notes
(unless you'd rather stay anonymous).

## What's actually in scope

Catalase is a **local-first desktop app** — most of its surface runs
entirely on the user's own machine with no Catalase-controlled server in the
loop. Concretely, the things most worth a careful look:

- **API key storage** (`apps/desktop/main/settingsStore.js`) — keys are
  encrypted via Electron's OS-level `safeStorage` (Windows Credential
  Manager / macOS Keychain / Linux keyring), not stored in plaintext.
- **The main↔renderer IPC surface** (`apps/desktop/main/preload.js`) — the
  renderer runs untrusted-ish content (rendered Markdown/HTML previews, AI
  output); anything reachable from there into `main/` deserves scrutiny.
- **The local WebSocket/HTTP API** (`packages/ai-backend`, bound to
  `127.0.0.1:7432`) — not exposed to the network by design, but a
  vulnerability here is still real if another local process or a malicious
  website (via `127.0.0.1` from a browser tab) could reach it.
- **Sandboxed previews** — the built-in Browser/Markdown/docx preview tabs
  run in a sandboxed iframe with `DOMPurify`-sanitized HTML; a bypass there
  is a real finding.
- **The `[PLACEHOLDER: portal.catalase.dev]` endpoints** — crash-report and
  newsletter POSTs. Not live yet, but will be a real attack surface once
  they are.

**Out of scope:** vulnerabilities that require the attacker to already have
arbitrary code execution on the user's machine (at that point the OS, not
Catalase, has been compromised), and issues in third-party dependencies
that should be reported upstream instead (though we'd still like to know,
so we can update).

## Our commitment

- We'll never ask you to disclose a vulnerability publicly before a fix is
  available.
- We won't pursue legal action against good-faith security research
  conducted under this policy.
