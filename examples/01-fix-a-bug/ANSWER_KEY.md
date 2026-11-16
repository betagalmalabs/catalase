# Answer key (spoilers)

The package has two independent bugs in `wordstats/core.py`.

1. `tokenize` never lowercases the text, so "The" and "the" are counted as different words.
   This makes `test_is_lowercase` and `test_is_case_insensitive` fail.
   Fix: `_WORD.findall(text.lower())`.
2. `top_n` slices with `ordered[: n - 1]`, an off-by-one that returns one item too few
   (and, for `n = 0`, everything except the last item).
   This makes the three `TopNTests` failures.
   Fix: `ordered[:n]`.

After both fixes, `python -m unittest` runs 10 tests and all pass.

To reset the exercise, restore the two lines above to their original form.
