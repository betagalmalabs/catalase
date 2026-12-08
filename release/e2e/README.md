# Catalase end-to-end suite

Playwright tests that drive the **installed** Windows app (`Catalase.exe`) black-box. The release
workflow (`.github/workflows/release.yml`, job `windows`) runs them against the installer it has
just built, before anything is staged, so a failure stops the release.

```
release/e2e/
  scripts/Install-Catalase.ps1     silent install of a setup .exe, checks the version
  scripts/Uninstall-Catalase.ps1   silent uninstall (cleanup)
  suite/                           the Playwright project (package.json, tests/, fixtures/, page-objects/)
```

The project lives in `suite/` and not `build/` on purpose: the repository's `.gitignore` ignores
every folder called `build/`, which would silently keep the suite out of a commit.

## Run it locally (Windows)

```powershell
.\scripts\Install-Catalase.ps1 -InstallerPath C:\path\to\Catalase-<version>-win-x64-setup.exe -ExpectedVersion <version>
cd suite
npm ci
npm run test:ci        # everything except @live-ai (needs Ollama + a model) and @known-bug (red on purpose)
npm run test:live-ai   # the live-AI tests, on a machine that has a model
npm run report         # open the HTML report
..\scripts\Uninstall-Catalase.ps1
```

`CATALASE_EXE` points the suite at an app installed somewhere else. When `CI` is set the
`discover-*` specs (selector-discovery dumps, no assertions) are skipped.

A test that is red because of a known app bug should carry the `@known-bug` tag so it does not stop
a release; one that needs a local model carries `@live-ai`.
