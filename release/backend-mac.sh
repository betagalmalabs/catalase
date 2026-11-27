#!/usr/bin/env bash
# Superseded by build-release-mac.sh --backend-only (one backend per CPU, in dist-mac-<arch>).
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/build-release-mac.sh" --backend-only "$@"
