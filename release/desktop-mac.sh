#!/usr/bin/env bash
# Builds the Catalase macOS app (.dmg + .zip) for THIS Mac's CPU. Run on a Mac.
# Needs: Node 24.x, Python 3.11+, Xcode command line tools (xcode-select --install).
# Output: apps/desktop/dist-mac/Catalase-<version>-mac-<arch>.dmg / .zip
#
# UNSIGNED and NOT notarized: Gatekeeper will block the first launch.
# Users open it via right-click > Open, or: xattr -dr com.apple.quarantine /Applications/Catalase.app
# Proper distribution needs an Apple Developer account ($99/yr) + notarization.
# Auto-update is not enabled on macOS.
#   ./desktop-mac.sh [--rebuild-backend]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP="$ROOT/apps/desktop"
BACKEND_BIN="$ROOT/packages/ai-backend/dist-mac/ai-backend"
step() { printf '\n==> %s\n' "$*"; }

[[ "$(uname -s)" == "Darwin" ]] || { echo "This script must run on macOS."; exit 1; }
command -v node >/dev/null || { echo "Node.js not found. Install Node 24.x."; exit 1; }
echo "Node $(node --version), npm $(npm --version)"

case "$(uname -m)" in arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac

if [[ "${1:-}" == "--rebuild-backend" || ! -x "$BACKEND_BIN" ]]; then
  step "Building the AI backend"
  "$ROOT/release/backend-mac.sh"
else
  echo "Using existing backend: $BACKEND_BIN"
fi

cd "$DESKTOP"
step "Installing dependencies (npm ci)"
npm ci

step "Checking version consistency"
npm run check:version

step "Building the app for $ARCH (5-10 minutes)"
npm run build:renderer
npx electron-builder --mac "--$ARCH" --publish never --config electron-builder.config.js -c.directories.output=dist-mac

step "Done"
cd dist-mac
ls -lh *.dmg *.zip 2>/dev/null || ls -lh
"$ROOT/release/make-checksums.sh" "$DESKTOP/dist-mac"
echo; echo "Output folder: $DESKTOP/dist-mac"
