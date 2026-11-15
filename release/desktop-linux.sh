#!/usr/bin/env bash
# Builds the Catalase Linux AppImage (self-updating) and .deb.
# Needs: Node 24.x, Python 3.11+ (+venv), and for the .deb: dpkg, fakeroot.
# Output: apps/desktop/dist/Catalase-<version>-linux-x64.AppImage / .deb, alpha-linux.yml
#   ./desktop-linux.sh [--rebuild-backend]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP="$ROOT/apps/desktop"
BACKEND_BIN="$ROOT/packages/ai-backend/dist-linux/ai-backend"
step() { printf '\n==> %s\n' "$*"; }

command -v node >/dev/null || { echo "Node.js not found. Install Node 24.x."; exit 1; }
echo "Node $(node --version), npm $(npm --version)"

if [[ "${1:-}" == "--rebuild-backend" || ! -x "$BACKEND_BIN" ]]; then
  step "Building the AI backend"
  "$ROOT/release/backend-linux.sh"
else
  echo "Using existing backend: $BACKEND_BIN"
fi

cd "$DESKTOP"
step "Installing dependencies (npm ci)"
npm ci

step "Checking version consistency"
npm run check:version

step "Building AppImage + deb (5-10 minutes)"
npm run dist:linux

step "Done"
cd dist
ls -lh *.AppImage *.deb alpha-linux.yml 2>/dev/null || ls -lh
"$ROOT/release/make-checksums.sh" "$DESKTOP/dist"
echo; echo "Output folder: $DESKTOP/dist"
