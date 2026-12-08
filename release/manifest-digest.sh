#!/usr/bin/env bash
# Prints one SHA-256 that stands for every release file in a folder: installers, blockmaps and update feeds.
#
#   release/manifest-digest.sh <folder> [--no-feeds]
#
# The build computes it over what it stages, the publish job computes it again over what it downloads, and the
# two must match. The digest is made of "<sha256>  <name>" lines (always two spaces) in byte order, so it depends only on the file
# names and contents, never on timestamps, paths or the OS. --no-feeds leaves out *.yml (macOS stages none).
set -euo pipefail
DIR=""; FEEDS=1
for a in "$@"; do
  case "$a" in
    --no-feeds) FEEDS=0 ;;
    -h|--help) sed -n '2,9p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) echo "unknown option: $a" >&2; exit 2 ;;
    *) DIR="$a" ;;
  esac
done
[[ -d "$DIR" ]] || { echo "usage: manifest-digest.sh <folder> [--no-feeds]" >&2; exit 2; }
cd "$DIR"

sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
# Only the hash from the tool's output, never its own line format: sha256sum on Windows (Git Bash) prints
# "<hash> *<name>" (binary mode) while Linux and macOS print "<hash>  <name>", and the digest built on one
# runner must equal the digest the gate computes on another.
hash_of() { sha "$1" | cut -d' ' -f1; }

shopt -s nullglob nocaseglob
pats=(*.exe *.dmg *.zip *.AppImage *.deb *.rpm *.blockmap)
[[ $FEEDS -eq 1 ]] && pats+=(*.yml)
files=()
for f in "${pats[@]}"; do
  [[ -f "$f" && "$f" != builder-debug.yml ]] && files+=("$f")
done
shopt -u nocaseglob
[[ ${#files[@]} -gt 0 ]] || { echo "error: no release files in $DIR" >&2; exit 1; }
printf '%s\n' "${files[@]}" | LC_ALL=C sort -u | while IFS= read -r f; do printf '%s  %s\n' "$(hash_of "$f")" "$f"; done | sha | cut -d' ' -f1
