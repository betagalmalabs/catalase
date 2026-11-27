#!/usr/bin/env bash
# Superseded by build-release-mac.sh (arm64 / x64 / both, output folder, signing). Kept so old commands work.
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/build-release-mac.sh" "$@"
