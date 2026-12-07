# Catalase 1.0.0-alpha.8 — Release Notes

**Release date:** 2026-12-07
**Supersedes:** 1.0.0-alpha.7
**Channel:** alpha — feed `alpha.yml`

## Summary

Fixes an error that ended Claude Code (Pro/Max) agent turns after the CLI read a large file. Everything
from alpha.7 is included.

## What changed

- **Claude Code (Pro/Max) no longer fails with `[UNKNOWN_ERROR]` on large output.** The CLI reports a tool
  result, such as the contents of a file it just read, as one line of output, and Catalase could only read a
  line of up to 64 KiB. A longer line ended the turn with "Something went wrong talking to
  'claude-code-cli:sonnet'". Catalase now reads lines of up to 10 MiB. A line still larger than that is skipped,
  the turn carries on, and the reply says part of the output was too large to read. Plain chat and agent turns
  are both fixed, on every Claude Code model.
- **A clearer error if it ever happens elsewhere.** An output line too large to read is now reported as
  `CLI_OUTPUT_TOO_LARGE`, with a hint to ask for a smaller file or range, instead of `UNKNOWN_ERROR`.
- **File names.** The Linux AppImage is named `Catalase-<version>-linux-x64.AppImage` like every other file; the
  builder's default had used `x86_64`. The release workflow checks the name rule before it builds and again
  before it publishes.
- **Release pipeline.** Builds are staged in a separate bucket and published to the gate only after every file
  matches the checksum its build recorded. Third-party build actions are pinned, and a pull request that touches
  the packaging files runs a full dry run. An optional macOS build (Apple silicon and Intel) is in the
  workflow but off until it has been tried on the build machines.
- **Repository.** The demo GIFs, documents and screenshots no longer contain personal paths, and a pre-commit
  and CI check keeps them out.

## Upgrading

Alpha.7 installs update through the gate's `alpha.yml` feed. No settings migration is needed.
