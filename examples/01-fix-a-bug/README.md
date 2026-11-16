# Example 01: fix a bug

A tiny Python package with two seeded bugs and a test suite that catches them. Use it to try an AI
coding assistant on a real edit-run-verify loop, with a known right answer.

- **Runs offline.** Standard library only, Python 3.8+.
- **Runs anywhere.** No GPU, no particular model, no account needed.
- **Small.** 8 files, a few seconds to run the tests.

## Run it

```
cd examples/01-fix-a-bug
python -m unittest -v        # 5 failures expected at the start
python -m wordstats "The cat sat. The cat ran."
```

## Try it

Open this folder in your editor, then follow [AGENT_INSTRUCTIONS.md](AGENT_INSTRUCTIONS.md) with
whichever assistant and model you use. When the tests pass, check your result against
[ANSWER_KEY.md](ANSWER_KEY.md).

## Layout

```
wordstats/core.py     the functions (contains the bugs)
wordstats/__main__.py command-line entry point
tests/test_core.py    10 tests; do not edit
AGENT_INSTRUCTIONS.md prompt and tips
ANSWER_KEY.md         spoilers
```
