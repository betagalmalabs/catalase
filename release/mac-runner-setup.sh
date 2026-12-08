#!/usr/bin/env bash
# Prepare a Mac as a self-hosted GitHub Actions runner for the macOS builds in
# .github/workflows/release.yml, so a release does not wait for (or fail on) a
# GitHub-hosted macOS runner.
#
# Each installer is best built natively: an Apple silicon Mac for arm64, an Intel Mac (or GitHub's
# macos-15-intel runner) for x64. An Apple silicon Mac can also build x64 under Rosetta, but that needs a
# Python with an x86_64 slice and is less reliable; it is only checked when you ask for --arch x64.
#
# Usage:
#   release/mac-runner-setup.sh check [--arch arm64|x64|both]
#       Report what is missing for a build of that CPU (default: this Mac's own). Exit 1 when
#       something required is.
#   release/mac-runner-setup.sh install --url <https://github.com/OWNER/REPO> --token <registration token> \
#                                       [--labels catalase-mac] [--dir ~/actions-runner-catalase] [--arch ...]
#       Download the runner, register it with the labels, install it as a LaunchAgent and start it.
#       Get the token in the repository: Settings > Actions > Runners > New self-hosted runner.
#       It expires after an hour and is used once.
#   release/mac-runner-setup.sh status | stop | start
#   release/mac-runner-setup.sh uninstall --token <removal token> [--dir ...]
#
# Then set the repository variable CATALASE_MAC_RUNNER_ARM64 (for an Apple silicon Mac) or
# CATALASE_MAC_RUNNER_X64 (for an Intel Mac) to the label (default: catalase-mac). The other CPU keeps
# using GitHub's runner unless you set its variable too.
# See "macOS on your own Mac" in docs/RELEASING.md before you register: a self-hosted runner on a
# public repository must never run code from pull requests.
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }

DEFAULT_LABELS="catalase-mac"
DEFAULT_DIR="$HOME/actions-runner-catalase"
BAD=0; WARN=0
ok()      { printf '  ok       %s\n' "$*"; }
missing() { printf '  MISSING  %s\n' "$*"; BAD=$((BAD + 1)); }
note()    { printf '  warning  %s\n' "$*"; WARN=$((WARN + 1)); }

cmd_check() {  # $1 = arm64 | x64 | both (default: this Mac's own CPU)
  [[ "$(uname -s)" == Darwin ]] || die "this has to run on the Mac that will build (uname says $(uname -s))"
  local host want_arch="${1:-}"; host="$(uname -m)"
  if [[ -z "$want_arch" ]]; then if [[ "$host" == arm64 ]]; then want_arch=arm64; else want_arch=x64; fi; fi
  case "$want_arch" in arm64|x64|both) ;; *) die "--arch must be arm64, x64 or both" ;; esac
  echo "Host: macOS $(sw_vers -productVersion), $host; checking for: $want_arch"

  if xcode-select -p >/dev/null 2>&1; then ok "Xcode command line tools"; else missing "Xcode command line tools: xcode-select --install"; fi
  for t in hdiutil codesign lipo; do
    if command -v "$t" >/dev/null 2>&1; then ok "$t"; else missing "$t (part of macOS / the command line tools)"; fi
  done
  if xcrun --find notarytool >/dev/null 2>&1; then ok "notarytool (needed to sign and notarize)"; else note "notarytool not found: only unsigned builds will work"; fi

  if command -v aws >/dev/null 2>&1; then ok "aws CLI (the build job stages with it)"; else missing "aws CLI: brew install awscli"; fi
  if command -v node >/dev/null 2>&1; then ok "node $(node -v) (the workflow installs its own; this is only a convenience)"; else note "node not on PATH (fine: actions/setup-node provides it)"; fi

  # Python 3.11+ for the CPU of each installer. The build script looks in these places.
  py_for() {  # $1 = arm64|x86_64 ; prints a matching python or nothing
    local want="$1" c out
    for c in /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3.11 /usr/local/bin/python3.12 /usr/local/bin/python3.11 \
             /Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12 /Library/Frameworks/Python.framework/Versions/3.11/bin/python3.11; do
      [[ -x "$c" ]] || continue
      if [[ "$want" == x86_64 && "$host" == arm64 ]]; then out="$(arch -x86_64 "$c" -c 'import platform,sys; print(platform.machine() if sys.version_info >= (3,11) else "old")' 2>/dev/null || true)"
      else out="$("$c" -c 'import platform,sys; print(platform.machine() if sys.version_info >= (3,11) else "old")' 2>/dev/null || true)"; fi
      [[ "$out" == "$want" ]] && { echo "$c"; return 0; }
    done
    return 1
  }
  local p
  if [[ "$want_arch" != x64 ]]; then   # arm64 or both
    if [[ "$host" != arm64 ]]; then missing "the Apple silicon installer needs an Apple silicon Mac (or GitHub's macos-15 runner)"
    elif p="$(py_for arm64)"; then ok "Apple silicon Python: $p"
    else missing "Apple silicon Python 3.11+: brew install python@3.12, or the python.org macOS installer"; fi
  fi
  if [[ "$want_arch" != arm64 ]]; then # x64 or both
    if [[ "$host" == arm64 ]]; then
      note "building the Intel installer on Apple silicon is the least reliable setup; a native Intel Mac or GitHub's macos-15-intel runner is better"
      if /usr/bin/pgrep -q oahd; then ok "Rosetta"; else missing "Rosetta (for the Intel installer): softwareupdate --install-rosetta --agree-to-license"; fi
      if p="$(py_for x86_64)"; then ok "Python with an x86_64 slice, run under Rosetta: $p"
      else missing "a Python 3.11+ with an x86_64 slice: the python.org 'macOS 64-bit universal2 installer' (no Homebrew needed)"; fi
    else
      if p="$(py_for x86_64)"; then ok "Intel Python: $p"; else missing "Python 3.11+: the python.org macOS installer, or brew install python@3.12"; fi
    fi
  fi

  local free_gb
  free_gb="$(df -g "$HOME" | awk 'NR==2 {print $4}')"
  if [[ "${free_gb:-0}" -ge 30 ]]; then ok "free disk: ${free_gb} GB"; else missing "free disk: ${free_gb:-?} GB (a build needs about 30 GB for the backend, node_modules and the installers)"; fi

  if pmset -g 2>/dev/null | awk '$1 == "sleep" {exit !($2 == 0)}'; then ok "system sleep is off"
  else note "the Mac may sleep while a job waits: sudo pmset -a sleep 0 (or tick 'Prevent automatic sleeping' in Battery / Energy settings)"; fi

  echo
  if [[ $BAD -gt 0 ]]; then echo "$BAD required item(s) missing."; return 1; fi
  if [[ $WARN -gt 0 ]]; then echo "Ready for a build ($WARN warning(s))."; else echo "Ready for a build."; fi
}

runner_asset() {
  case "$(uname -m)" in arm64) echo osx-arm64 ;; x86_64) echo osx-x64 ;; *) die "unknown CPU $(uname -m)" ;; esac
}

parse_opts() {
  URL=""; TOKEN=""; LABELS="$DEFAULT_LABELS"; DIR="$DEFAULT_DIR"; ARCH=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --url)    URL="${2:?--url needs a value}"; shift 2 ;;
      --token)  TOKEN="${2:?--token needs a value}"; shift 2 ;;
      --labels) LABELS="${2:?--labels needs a value}"; shift 2 ;;
      --dir)    DIR="${2:?--dir needs a value}"; shift 2 ;;
      --arch)   ARCH="${2:?--arch needs arm64, x64 or both}"; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
}

cmd_install() {
  parse_opts "$@"
  [[ "$(uname -s)" == Darwin ]] || die "run this on the Mac that will build"
  [[ "$URL" =~ ^https://github\.com/[^/]+/[^/]+$ ]] || die "--url must look like https://github.com/OWNER/REPO"
  [[ -n "$TOKEN" ]] || die "--token is required (Settings > Actions > Runners > New self-hosted runner)"
  [[ ! -e "$DIR/.runner" ]] || die "$DIR already has a registered runner; run 'uninstall' first, or pick another --dir"
  cmd_check "$ARCH" || die "fix the items above first"

  local asset api tarball dl
  asset="$(runner_asset)"
  api="$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest)"
  dl="$(printf '%s' "$api" | grep -o "https://[^\"]*actions-runner-${asset}-[0-9.]*\\.tar\\.gz" | head -1)"
  [[ -n "$dl" ]] || die "could not find the actions-runner ${asset} download"
  echo "Downloading $dl"
  mkdir -p "$DIR"; tarball="$DIR/runner.tar.gz"
  curl -fsSL -o "$tarball" "$dl"
  tar -xzf "$tarball" -C "$DIR"; rm -f "$tarball"

  ( cd "$DIR"
    ./config.sh --unattended --url "$URL" --token "$TOKEN" --labels "$LABELS" \
      --name "$(scutil --get ComputerName 2>/dev/null || hostname)-catalase" --work _work --replace
    ./svc.sh install
    ./svc.sh start
    ./svc.sh status || true )
  cat <<MSG

Registered with the labels: self-hosted, macOS, $(uname -m | sed 's/x86_64/X64/; s/arm64/ARM64/'), $LABELS
Next, in the repository, set the variable  CATALASE_MAC_RUNNER_$([[ "$(uname -m)" == arm64 ]] && echo ARM64 || echo X64) = ${LABELS%%,*}
and run a dry run of the Release workflow. The runner is a LaunchAgent: it runs while you are logged in,
which code signing needs. Keep this Mac awake, logged in and online while a release builds.
MSG
}

cmd_service() {  # status | stop | start
  parse_opts "$@"
  [[ -x "$DIR/svc.sh" ]] || die "no runner in $DIR (use --dir)"
  ( cd "$DIR" && ./svc.sh "$1" )
}

cmd_uninstall() {
  parse_opts "$@"
  [[ -x "$DIR/svc.sh" ]] || die "no runner in $DIR (use --dir)"
  [[ -n "$TOKEN" ]] || die "--token is required: Settings > Actions > Runners > the runner > Remove"
  ( cd "$DIR"; ./svc.sh stop || true; ./svc.sh uninstall || true; ./config.sh remove --token "$TOKEN" )
  echo "Removed. Delete $DIR when you no longer need it, and unset the CATALASE_MAC_RUNNER_* variable."
}

sub="${1:-}"; [[ $# -gt 0 ]] && shift
case "$sub" in
  check)
    ARCH=""
    while [[ $# -gt 0 ]]; do case "$1" in --arch) ARCH="${2:?--arch needs a value}"; shift 2 ;; *) die "unknown option: $1" ;; esac; done
    cmd_check "$ARCH" ;;
  install)          cmd_install "$@" ;;
  status|stop|start) cmd_service "$sub" "$@" ;;
  uninstall)        cmd_uninstall "$@" ;;
  *) sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; [[ -z "$sub" || "$sub" == -h || "$sub" == --help ]] || exit 2 ;;
esac
