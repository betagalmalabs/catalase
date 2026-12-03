# Catalase 1.0.0-alpha.7 — Release Notes

**Release date:** 2026-12-02
**Supersedes:** 1.0.0-alpha.6
**Channel:** alpha — feed `alpha.yml`

## Summary

Image attachments now work in every chat mode. Everything from alpha.6 is included.

## What changed

- **Images in Agent and Plan mode.** The attach button used to be disabled outside Chat
  mode, and the agent request never carried the images. Both are fixed. Cloud vision
  models receive the images in the plan draft, the tool loop and the execute-plan step.
  Claude Code (Pro/Max) reads them from temporary files inside the workspace, which are
  deleted when the run ends. Local models and the other coding-plan CLIs still cannot
  accept images and say so, exactly as in Chat mode.
- **File names.** Every release file now follows `Catalase-<version>-<os>-<arch>[-setup|-portable].<ext>`
  (for example `Catalase-1.0.0-alpha.7-win-x64-setup.exe`, `Catalase-1.0.0-alpha.7-linux-x64.rpm`), and the
  release workflow refuses to publish a file that breaks the rule. The first update from alpha.6 downloads the
  full installer, because the file name changed.
- **Release pipeline.** Release staging now uploads only installers and update feeds, not
  unpacked app folders.
- **Repository.** Agent-authoring scaffolding is no longer tracked in the public repo.

## Upgrading

Alpha.6 installs update through the gate's `alpha.yml` feed. No settings migration is needed.
