import unittest

from wordstats import average_word_length, tokenize, top_n, word_frequencies


class TokenizeTests(unittest.TestCase):
    def test_ignores_punctuation_and_digits(self):
        self.assertEqual(tokenize("hi, there 42!"), ["hi", "there"])

    def test_is_lowercase(self):
        self.assertEqual(tokenize("Hello WORLD"), ["hello", "world"])


class FrequencyTests(unittest.TestCase):
    def test_counts_words(self):
        self.assertEqual(word_frequencies("a b a"), {"a": 2, "b": 1})

    def test_is_case_insensitive(self):
        self.assertEqual(word_frequencies("The the THE cat"), {"the": 3, "cat": 1})


class TopNTests(unittest.TestCase):
    FREQS = {"the": 3, "cat": 2, "sat": 2, "on": 1}

    def test_returns_n_items_highest_first(self):
        self.assertEqual(top_n(self.FREQS, 2), [("the", 3), ("cat", 2)])

    def test_ties_are_alphabetical(self):
        self.assertEqual(top_n(self.FREQS, 3), [("the", 3), ("cat", 2), ("sat", 2)])

    def test_n_larger_than_vocabulary(self):
        self.assertEqual(len(top_n(self.FREQS, 10)), 4)

    def test_zero_returns_empty(self):
        self.assertEqual(top_n(self.FREQS, 0), [])


class AverageLengthTests(unittest.TestCase):
    def test_average(self):
        self.assertAlmostEqual(average_word_length("aa bbbb"), 3.0)

    def test_empty_text(self):
        self.assertEqual(average_word_length(""), 0.0)


if __name__ == "__main__":
    unittest.main()
