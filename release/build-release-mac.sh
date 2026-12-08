#!/usr/bin/env bash
# Builds the Catalase macOS release (.dmg + .zip + update feed) on a Mac, for Apple silicon (arm64),
# Intel (x64) or both, into a folder you choose. Run it on the Mac itself (a Mac mini works).
#
#   release/build-release-mac.sh [options]
#
# Options:
#   --arch ARCH        arm64, x64 or both. Default: this Mac's CPU. "both" and "x64" on an Apple silicon Mac
#                      need Rosetta and an Intel (x86_64) Python; see "Intel build on Apple silicon" below.
#   --out DIR          Output folder (default: release/out/mac). Created if missing.
#   --sign             Sign with a Developer ID certificate and notarize. Needs APPLE_ID,
#                      APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID in the environment, and a
#                      "Developer ID Application" certificate in the login keychain.
#   --rebuild-backend  Refreeze the AI backend even if one exists for that arch.
#   --skip-verify      Skip the /health probe of the frozen backend.
#   --backend-only     Build only the AI backend(s).
#   --dry-run          Print the plan and run nothing.
#
# Why one backend per CPU: the AI backend is a frozen Python program (PyInstaller). It cannot be
# cross-compiled, and an arm64 backend does not run on an Intel Mac (or the reverse). The app itself is
# built once per arch, each with its own backend, so you get two separate installers, not one universal one.
#
# Intel build on Apple silicon (not recommended; a native Intel Mac or GitHub's Intel runner is more reliable):
# install Rosetta (softwareupdate --install-rosetta --agree-to-license) and a Python 3.11+ that carries an x86_64
# slice. The python.org "macOS 64-bit universal2 installer" does, needs no Homebrew, and is found at
# /Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12 (and linked into /usr/local/bin). Homebrew's
# Intel prefix on Apple silicon is unsupported by Homebrew. Some wheels (cryptography) may then compile from source.
#
# CI: .github/workflows/release.yml runs this once per CPU on a native runner (--backend-only first, then the full
# build with CATALASE_SKIP_NPM_CI=1), with the certificate imported by release/mac-keychain.sh.
#
# Unsigned builds: Gatekeeper blocks the first launch. Users open the app with right-click > Open, or run
# xattr -dr com.apple.quarantine /Applications/Catalase.app. Auto-update is not enabled on macOS.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP="$ROOT/apps/desktop"
BACKEND="$ROOT/packages/ai-backend"
HOST="$(uname -m)"; [[ "$HOST" == arm64 ]] && HOST_ARCH=arm64 || HOST_ARCH=x64
ARCH="$HOST_ARCH"; OUT="$ROOT/release/out/mac"; SIGN=0; REBUILD=0; SKIP_VERIFY=0; BACKEND_ONLY=0; DRY=0

step() { printf '\n==> %s\n' "$*"; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch)            ARCH="${2:?--arch needs arm64, x64 or both}"; shift 2 ;;
    --out)             OUT="${2:?--out needs a folder}"; shift 2 ;;
    --sign)            SIGN=1; shift ;;
    --rebuild-backend) REBUILD=1; shift ;;
    --skip-verify)     SKIP_VERIFY=1; shift ;;
    --backend-only)    BACKEND_ONLY=1; shift ;;
    --dry-run)         DRY=1; shift ;;
    -h|--help)         sed -n '2,28p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
case "$ARCH" in arm64|x64|both) ;; *) die "--arch must be arm64, x64 or both" ;; esac
[[ "$(uname -s)" == Darwin ]] || die "this script must run on macOS."
if [[ "$ARCH" == arm64 || "$ARCH" == both ]] && [[ "$HOST_ARCH" != arm64 ]]; then
  die "an arm64 build needs an Apple silicon Mac (the arm64 backend cannot be frozen on Intel)."
fi
ARCHES=(); case "$ARCH" in both) ARCHES=(arm64 x64) ;; *) ARCHES=("$ARCH") ;; esac
[[ $DRY -eq 1 ]] || mkdir -p "$OUT"
OUT="$(cd "$OUT" 2>/dev/null && pwd || echo "$OUT")"

if [[ $BACKEND_ONLY -eq 0 && $DRY -eq 0 ]]; then
  command -v node >/dev/null || die "Node.js not found. Install Node 24.x."
  xcode-select -p >/dev/null 2>&1 || die "Xcode command line tools missing: xcode-select --install"
  echo "Node $(node --version), npm $(npm --version)"
fi
if [[ $SIGN -eq 1 ]]; then
  for v in APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID; do [[ -n "${!v:-}" ]] || die "--sign needs $v in the environment."; done
  security find-identity -v -p codesigning | grep -q "Developer ID Application" || die "no 'Developer ID Application' certificate in the keychain."
  export CATALASE_MAC_SIGNING=1
fi

# ---- AI backend, once per arch ---------------------------------------------------------------------------
# Runs a command natively, or under Rosetta for an x64 build on Apple silicon.
as_arch() { local a="$1"; shift; if [[ "$a" == x64 && "$HOST_ARCH" == arm64 ]]; then arch -x86_64 "$@"; else "$@"; fi; }

find_python() {  # $1 = arch; prints a Python 3.11+ whose CPU matches
  local a="$1" want c p
  [[ "$a" == arm64 ]] && want=arm64 || want=x86_64
  for c in /usr/local/bin/python3.12 /usr/local/bin/python3.11 /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3.11 \
           /Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12 /Library/Frameworks/Python.framework/Versions/3.11/bin/python3.11 \
           python3.12 python3.11 python3; do
    p="$(command -v "$c" 2>/dev/null || true)"; [[ -n "$p" ]] || continue
    [[ "$(as_arch "$a" "$p" -c 'import platform,sys; print(platform.machine() if sys.version_info >= (3,11) else "old")' 2>/dev/null || true)" == "$want" ]] && { echo "$p"; return 0; }
  done
  return 1
}

build_backend() {  # $1 = arch
  local a="$1" dest="$BACKEND/dist-mac-$1" py vpy want
  want="$([[ $a == arm64 ]] && echo arm64 || echo x86_64)"
  if [[ -x "$dest/ai-backend" && $REBUILD -eq 0 ]]; then echo "Using existing $a backend: $dest/ai-backend"; return; fi
  step "AI backend ($a)"
  if [[ "$a" == x64 && "$HOST_ARCH" == arm64 ]]; then
    /usr/bin/pgrep -q oahd || die "Rosetta is not installed: softwareupdate --install-rosetta --agree-to-license"
  fi
  py="$(find_python "$a")" || die "no Python 3.11+ for $a found. $([[ "$a" == x64 ]] && echo 'Install the python.org universal2 Python (see the header of this script).' || echo 'brew install python@3.12')"
  echo "Using $py ($(as_arch "$a" "$py" --version))"
  if [[ $DRY -eq 1 ]]; then echo "+ venv .venv-$a, pip install, build_ai_backend.py, copy to $dest, probe /health"; return; fi
  cd "$BACKEND"
  [[ -x ".venv-$a/bin/python" ]] || as_arch "$a" "$py" -m venv ".venv-$a"
  vpy="$BACKEND/.venv-$a/bin/python"
  as_arch "$a" "$vpy" -m pip install --upgrade pip
  as_arch "$a" "$vpy" -m pip install -r requirements.txt pyinstaller
  rm -rf dist/ai-backend            # a stale binary from the other arch must never be copied
  as_arch "$a" "$vpy" build_ai_backend.py
  mkdir -p "$dest"; cp dist/ai-backend "$dest/ai-backend"; chmod +x "$dest/ai-backend"
  [[ "$(lipo -archs "$dest/ai-backend")" == "$want" ]] || die "the frozen backend has the wrong CPU type: $(lipo -archs "$dest/ai-backend")"
  if [[ $SKIP_VERIFY -eq 0 ]]; then
    echo "Probing /health ($a)"
    as_arch "$a" "$dest/ai-backend" >"/tmp/catalase-backend-verify-$a.log" 2>&1 &
    local pid=$! ok=0
    for _ in $(seq 1 30); do curl -sf http://127.0.0.1:7432/health >/dev/null && { ok=1; break; }; sleep 2; done
    kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
    [[ $ok -eq 1 ]] || { cat "/tmp/catalase-backend-verify-$a.log"; die "the $a backend did not answer /health within 60s"; }
    echo "Health OK"
  fi
  cd "$ROOT"
}
for a in "${ARCHES[@]}"; do build_backend "$a"; done
[[ $BACKEND_ONLY -eq 1 ]] && { step "Done"; ls -lh "$BACKEND"/dist-mac-*/ai-backend 2>/dev/null || true; exit 0; }

# ---- App icon (.icns), made once from build/icon.png -------------------------------------------------------
if [[ ! -f "$DESKTOP/build/icon.icns" ]]; then
  step "Making build/icon.icns"
  if [[ $DRY -eq 1 ]]; then echo "+ sips + iconutil"; else
    SET="$(mktemp -d)/icon.iconset"; mkdir -p "$SET"
    for s in 16 32 128 256 512; do
      sips -z $s $s "$DESKTOP/build/icon.png" --out "$SET/icon_${s}x${s}.png" >/dev/null
      sips -z $((s*2)) $((s*2)) "$DESKTOP/build/icon.png" --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
    done
    iconutil -c icns "$SET" -o "$DESKTOP/build/icon.icns"
  fi
fi

# ---- Desktop app -------------------------------------------------------------------------------------------
step "Building the app for: ${ARCHES[*]}"
if [[ $DRY -eq 1 ]]; then
  echo "+ npm ci; npm run check:version; build:renderer; build-info; electron-builder --mac ${ARCHES[*]} -> $OUT"
  exit 0
fi
# Official builds: CATALASE_GATE_URL=https://<gate> bakes in the update feed (gate: website repo, services/gate). Unset = no feed.
[[ -n "${CATALASE_GATE_URL:-}" ]] && export CATALASE_UPDATE_URL="${CATALASE_GATE_URL%/}/v1/updates"
cd "$DESKTOP"
# CI installs the dependencies in an earlier step that holds no signing secret, then sets CATALASE_SKIP_NPM_CI=1.
if [[ "${CATALASE_SKIP_NPM_CI:-}" == 1 && -d node_modules ]]; then echo "Using the installed node_modules (CATALASE_SKIP_NPM_CI=1)"; else npm ci; fi
# node-pty's spawn-helper can arrive without the execute bit; terminals then fail with "posix_spawnp failed".
chmod +x node_modules/node-pty/prebuilds/darwin-*/spawn-helper 2>/dev/null || true
npm run check:version
npm run build:renderer
npm run build-info
EB_ARCH=(); for a in "${ARCHES[@]}"; do EB_ARCH+=("--$a"); done
# Spotlight indexing a freshly mounted disk image is what makes hdiutil answer "Resource busy" when the
# DMG is detached, a known flake on CI Macs. Turn indexing off where passwordless sudo exists (GitHub's
# runners; skipped silently elsewhere), and retry the packaging, because the failure is intermittent.
sudo -n mdutil -a -i off >/dev/null 2>&1 || true
built=0
for attempt in 1 2 3; do
  # Eject anything an earlier attempt left mounted, and start from an empty output folder.
  for v in /Volumes/Catalase*; do [[ -d "$v" ]] && hdiutil detach -force "$v" >/dev/null 2>&1 || true; done
  rm -rf dist-mac
  if npx electron-builder --mac "${EB_ARCH[@]}" --publish never --config electron-builder.config.js -c.directories.output=dist-mac; then built=1; break; fi
  echo "warning: electron-builder failed (attempt $attempt of 3)"
  [[ $attempt -lt 3 ]] && sleep $((attempt * 20))
done
[[ $built -eq 1 ]] || die "electron-builder failed 3 times; see the log above (a repeated 'Resource busy' means the Mac cannot detach disk images: restart it, or build on another runner)"

# ---- Check what was built -------------------------------------------------------------------------------------
step "Checking the packages"
for a in "${ARCHES[@]}"; do
  dir="dist-mac/mac-$a"; [[ "$a" == x64 && ! -d "$dir" ]] && dir="dist-mac/mac"
  APP="$(ls -d "$dir"/*.app 2>/dev/null | head -1)"; [[ -n "$APP" ]] || die "no .app found for $a in $dir"
  BIN="$APP/Contents/Resources/ai-backend/ai-backend"
  [[ -x "$BIN" ]] || die "$a app has no executable AI backend ($BIN)"
  want="$([[ $a == arm64 ]] && echo arm64 || echo x86_64)"
  [[ "$(lipo -archs "$BIN")" == "$want" ]] || die "$a app carries a $(lipo -archs "$BIN") backend"
  [[ "$(lipo -archs "$APP/Contents/MacOS/Catalase")" == "$want" ]] || die "$a app has the wrong main binary: $(lipo -archs "$APP/Contents/MacOS/Catalase")"
  echo "ok ($a): backend and app are $want"
  if [[ $SIGN -eq 1 ]]; then
    codesign --verify --deep --strict "$APP" && echo "ok ($a): signature valid"
    spctl -a -t exec -vv "$APP" 2>&1 | head -2 || true
  fi
done
if [[ $SIGN -eq 1 ]]; then for d in dist-mac/*.dmg; do xcrun stapler validate "$d" || echo "warning: $d is not stapled"; done; fi

# ---- Collect, checksum -----------------------------------------------------------------------------------------
step "Copying to $OUT"
find dist-mac -maxdepth 1 -type f \( -name '*.dmg' -o -name '*.zip' -o -name '*.blockmap' -o -name '*.yml' \) ! -name builder-debug.yml -exec cp -f {} "$OUT/" \;
bash "$ROOT/release/make-checksums.sh" "$OUT"
step "Done"
ls -lh "$OUT"
echo; echo "Output folder: $OUT"
