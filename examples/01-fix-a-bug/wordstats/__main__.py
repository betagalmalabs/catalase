"""Usage: python -m wordstats "some text to analyse" """
import sys

from .core import average_word_length, top_n, word_frequencies


def main(argv):
    text = " ".join(argv) if argv else sys.stdin.read()
    for word, count in top_n(word_frequencies(text), 3):
        print(f"{word}: {count}")
    print(f"average word length: {average_word_length(text):.2f}")


if __name__ == "__main__":
    main(sys.argv[1:])
