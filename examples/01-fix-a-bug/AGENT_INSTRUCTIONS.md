# Agent instructions: fix the failing tests

Copy everything under "Prompt" into your coding assistant. These instructions do not depend on a
particular model, provider, or hardware. A small local model, a large cloud model and a subscription
CLI can all follow them; smaller models just need the optional "smaller steps" variant.

## Setup (any machine, no network)

- Python 3.8 or newer. Nothing to install: the project uses the standard library only.
- Open this folder (`01-fix-a-bug`) as the project root, so the paths below resolve.
- Check the starting state: `python -m unittest -v` (use `python3` if that is your command).
  Several tests fail. That is expected.

## Prompt

> This folder is a small Python package, `wordstats`, with unit tests in `tests/`.
> Some tests fail. Find the root cause of each failure in the code under `wordstats/` and fix it.
>
> Rules:
> 1. Do not edit anything in `tests/`. The tests describe the intended behaviour.
> 2. Run `python -m unittest -v` first, read the failures, and explain the cause before changing code.
> 3. Make the smallest change that fixes each cause. Do not rewrite or reformat unrelated code.
> 4. Run the tests again and report the result.
> 5. If you cannot run commands, say so and reason from the code and the test output I paste.
>
> When done, list each root cause in one sentence, and the line you changed.

## Optional: smaller steps (for small or slow models)

Send these as separate messages instead of one prompt:

1. "Run `python -m unittest -v` and show me the failing test names. Change nothing yet."
2. "For the failing tests in `TokenizeTests` and `FrequencyTests`, which function is wrong and why?"
3. "Fix only that function, then rerun the tests."
4. "Now do the same for the failures in `TopNTests`."

## If your tool has approval settings

Any setting works. "Ask before every change" is a good choice for a first run, because you can read each
edit before it is applied. If your tool has an undo for file writes, try it once and re-apply the fix.

## What a good result looks like

- All tests pass.
- Only files under `wordstats/` changed.
- The explanation names the cause, not just the symptom.

Compare with `ANSWER_KEY.md` only after you have tried it (it contains the answers).
