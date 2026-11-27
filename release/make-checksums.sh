#!/usr/bin/env sh
# Catalase — writes SHA256SUMS.txt next to a folder of build artifacts.
# Linux/macOS counterpart of make-checksums.ps1 (same format, same
# purpose); called by desktop-linux.sh / desktop-mac.sh, or by hand after
# gathering artifacts from several build folders into one place.
#
# Output format matches Linux `sha256sum` exactly (lowercase hex, two-space
# separator), so `sha256sum -c SHA256SUMS.txt` (Linux/WSL) and
# `shasum -a 256 -c SHA256SUMS.txt` (macOS) both verify it as-is.
#
# Usage: ./release/make-checksums.sh <folder>
set -eu

DIR="${1:-}"
if [ -z "$DIR" ] || [ ! -d "$DIR" ]; then
    echo "usage: $0 <folder>" >&2
    exit 2
fi

# sha256sum exists on Linux and in Git Bash; macOS ships only shasum, so
# fall back to it rather than failing on the platform this script exists
# for in the first place.
if command -v sha256sum >/dev/null 2>&1; then
    HASH_CMD="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
    HASH_CMD="shasum -a 256"
else
    echo "error: need sha256sum or shasum on PATH" >&2
    exit 1
fi

OUT="$DIR/SHA256SUMS.txt"
# Sorted (ls is locale-dependent, hence LC_ALL=C) and restricted to the
# distributable types, matching make-checksums.ps1 and the CI workflow's
# `sha256sum *.exe *.AppImage *.deb *.rpm` set.
( cd "$DIR" && LC_ALL=C ls * | grep -iE '\.(exe|appimage|deb|rpm|dmg|zip)$' | LC_ALL=C sort | xargs $HASH_CMD > "$OUT" )

echo "Wrote $OUT"
cat "$OUT"
