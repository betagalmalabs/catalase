#!/usr/bin/env bash
# Builds the Catalase AI backend for Linux.
# Needs: python3.11+ (3.12 recommended), python3-venv, internet.
# Output: packages/ai-backend/dist-linux/ai-backend  (where electron-builder looks)
#
# Build on the OLDEST distro you want to support: a PyInstaller binary only
# runs where glibc >= the build machine's (CI uses ubuntu / Debian 12).
#   ./backend-linux.sh [--skip-verify]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND="$ROOT/packages/ai-backend"
SKIP_VERIFY=0; [[ "${1:-}" == "--skip-verify" ]] && SKIP_VERIFY=1
step() { printf '\n==> %s\n' "$*"; }

step "Finding Python 3.11+"
PY=""
for c in python3.12 python3.11 python3; do
  if command -v "$c" >/dev/null && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)'; then PY="$c"; break; fi
done
[[ -n "$PY" ]] || { echo "Python 3.11+ not found (try: sudo apt install python3.12 python3.12-venv)"; exit 1; }
echo "Using $($PY --version)"

cd "$BACKEND"
step "Creating virtual environment (.venv)"
[[ -x .venv/bin/python ]] || "$PY" -m venv .venv
VPY="$BACKEND/.venv/bin/python"

step "Installing requirements and PyInstaller"
"$VPY" -m pip install --upgrade pip
"$VPY" -m pip install -r requirements.txt
"$VPY" -m pip install pyinstaller

step "Freezing the backend (several minutes)"
"$VPY" build_ai_backend.py

mkdir -p dist-linux
cp dist/ai-backend dist-linux/ai-backend
chmod +x dist-linux/ai-backend

if [[ $SKIP_VERIFY -eq 0 ]]; then
  step "Verifying the frozen backend answers /health"
  ./dist-linux/ai-backend >/tmp/catalase-backend-verify.log 2>&1 &
  PID=$!
  trap 'kill "$PID" 2>/dev/null || true' EXIT
  ok=0
  for _ in $(seq 1 30); do
    if curl -sf http://127.0.0.1:7432/health >/dev/null; then ok=1; break; fi
    sleep 2
  done
  if [[ $ok -ne 1 ]]; then echo "Backend did not answer /health within 60s:"; cat /tmp/catalase-backend-verify.log; exit 1; fi
  echo "Health OK"
fi

step "Done"
ls -lh "$BACKEND/dist-linux/ai-backend"
