"""Core helpers. Pure standard library; no network, no extra packages."""
import re

_WORD = re.compile(r"[A-Za-z']+")


def tokenize(text):
    """Split text into lowercase words. Punctuation and digits are ignored."""
    return _WORD.findall(text)


def word_frequencies(text):
    """Return a dict mapping each word to how many times it appears.

    Counting is case-insensitive: "The" and "the" are the same word.
    """
    counts = {}
    for word in tokenize(text):
        counts[word] = counts.get(word, 0) + 1
    return counts


def top_n(freqs, n):
    """Return the n most common (word, count) pairs.

    Highest count first. Words with equal counts are ordered alphabetically.
    If there are fewer than n words, return all of them.
    """
    ordered = sorted(freqs.items(), key=lambda item: (-item[1], item[0]))
    return ordered[: n - 1]


def average_word_length(text):
    """Return the mean length of the words in text, or 0.0 if there are none."""
    words = tokenize(text)
    if not words:
        return 0.0
    return sum(len(w) for w in words) / len(words)
