# PII gate

Stops personal data from reaching a commit, in Prod, Git (the public mirror) and the website repo. The same
script lives at `scripts/pii-gate/pii_gate.py` in each.

## What it finds

- User-profile paths: `C:\Users\<name>`, the 8.3 form `NAME~1`, `/Users/<name>`, `/home/<name>`
- E-mail addresses that are not on the allow list (`@catalase.dev`, `example.*`, reserved TLDs and GitHub noreply addresses pass)
- Your own names and identifiers (see below), in text **and inside images and GIFs** (OCR, every distinct frame)
- Credentials: private keys, AWS / GitHub / Slack / Google / Anthropic keys

Matches are masked in the output (`va*****`), because a CI log of a public repo is public.

## One-time setup per clone

```powershell
python scripts/pii-gate/pii_gate.py --install
winget install UB-Mannheim.TesseractOCR      # image checks; also: pip install pillow
```

`--install` writes `.git/hooks/pre-commit` (it runs for GitHub Desktop and the command line), adds `.pii-terms` to
`.git/info/exclude` (no `.gitignore` change) and creates `~/.catalase-pii-terms`. Put your own names there, one per
line: full name, nickname, Windows short name (`ABCDEF~1`), work and personal e-mail, employer. The file is shared by
every Catalase repo on the machine and is never committed. Your OS user name and `git config user.email` are added
automatically.

In CI set the repository secret `PII_TERMS` (same format) so `.github/workflows/pii-gate.yml` knows your names too.

## Everyday use

| Command | What it does |
|---|---|
| `--staged` | what the pre-commit hook runs |
| `--all` | every tracked and untracked-but-not-ignored file |
| `--diff origin/main` | files changed against a revision (CI) |
| `--paths a.md b.gif` | specific files |
| `--paths a.md b.gif --fix` / `--all --fix` | redact text (`<user>`, `<email>`, `<redacted>`) and blur the flagged lines in images, in the working tree; review `git diff`, then stage again |
| `--authors` | commit author and committer identities in history |

A commit that fails the gate can be forced with `git commit --no-verify`; the CI job still fails it.
Images are checked only when Tesseract and Pillow are present; without them an image fails the gate
(`PII_GATE_SKIP_IMAGES=1` skips them on purpose). Results for unchanged images are cached in `.git/`.

## Allow list

`.pii-allow` at the repo root (tracked, so it must hold no real personal data): `email: x@y.z`, `text: literal`,
`path: glob` (skip a file), `# comment`. Use it for the fake data in tests.

## Cleaning history that already has personal data

`pii_gate.py` only guards new commits. For what is already committed, `scrub_history.py` writes a rewritten copy of a
clone into a NEW bare repository (your clone is untouched) and verifies it. Commit your work first, then:

```powershell
pip install git-filter-repo
python scripts/pii-gate/scrub_history.py --out ..\Catalase-clean.git --drop-path TEST_TRACKER.md   # --drop-path only if a file must vanish from every commit
```

It rewrites, in every commit of the branches that exist on `origin` and all tags: user paths, e-mails, your owner terms
and credentials in text, commit and tag messages; author, committer and tagger e-mails outside the allow list (they become
`Betagalma Tech <support@catalase.dev>`, or `--identity "Name <email>"`); and pictures (an old version of a picture that is still
in the tip is replaced by the tip version, a picture that is gone is OCR-checked and blurred). It ends by scanning the
result and printing the push commands. The old-to-new hash list is in `<out>/filter-repo/commit-map`.

After rewriting (GitHub keeps the old commits until you do these):

1. Merge or close open pull requests; turn off branch protection that blocks force pushes, temporarily.
2. `git -C <out> push --force <url> --all` and `--tags`. Delete any other remote branch that still has the old history.
3. Old commits stay reachable on GitHub by their hash, in cached views, in `refs/pull/*` and in forks. Only GitHub Support can
   remove cached views and pull-request references: open a request at support.github.com, give the repository and the old
   hashes (the first column of `commit-map`). Delete or ask owners to delete forks.
4. Delete your old clones and local backup branches, then `git clone` again. Pushing from a clone made before the rewrite
   puts the data back.
5. Contributions on GitHub are matched by commit e-mail: commits whose e-mail was rewritten stop counting toward that profile.

## Limits

- The gate does not rewrite history: use `scrub_history.py` above (`--authors` lists identities still in history).
- OCR can miss text that is tiny, low-contrast or stylised. Treat a clean image scan as strong, not absolute.
- PDFs and other binaries are not scanned.
