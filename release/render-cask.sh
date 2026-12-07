#!/usr/bin/env bash
# Writes the Homebrew cask for a published macOS release, from the release's SHA256SUMS.txt.
#
#   release/render-cask.sh --version 1.0.0-alpha.7 --sums SHA256SUMS.txt --token catalase@alpha \
#       --gate-url https://gate.catalase.dev --out Casks/<token>.rb [--unsigned]
#
# One cask per channel: catalase (stable), catalase@beta, catalase@alpha. The cask covers Apple silicon and Intel,
# needs macOS 13 or newer (the Electron line in apps/desktop requires it), and downloads through the gate.
# --unsigned adds a step that clears the quarantine flag; leave it out once the app is signed and notarized.
#
# Downloads through the gate send "Authorization: Bearer $HOMEBREW_CATALASE_TOKEN". The gate must accept such a
# token on /v1/downloads (a personal download token a signed-in user creates); until it does, `brew install` gets 401.
set -euo pipefail
VERSION=""; SUMS=""; TOKEN=""; GATE=""; OUT=""; UNSIGNED=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="${2:?}"; shift 2 ;;
    --sums) SUMS="${2:?}"; shift 2 ;;
    --token) TOKEN="${2:?}"; shift 2 ;;
    --gate-url) GATE="${2:?}"; shift 2 ;;
    --out) OUT="${2:?}"; shift 2 ;;
    --unsigned) UNSIGNED=1; shift ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
die() { echo "error: $*" >&2; exit 1; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?$ ]] || die "--version must look like 1.0.0 or 1.0.0-alpha.7"
[[ -f "$SUMS" ]] || die "--sums must be the release's SHA256SUMS.txt"
[[ "$TOKEN" =~ ^catalase(@(alpha|beta))?$ ]] || die "--token must be catalase, catalase@beta or catalase@alpha"
[[ "$GATE" =~ ^https://[A-Za-z0-9.-]+$ ]] || die "--gate-url must be an https origin with no path"
[[ -n "$OUT" ]] || die "--out is required"

sum_of() {  # $1 = arch; the checksum of that arch's dmg, or fail
  local name="Catalase-${VERSION}-mac-$1.dmg" h
  h="$(awk -v n="$name" '{ f=$2; sub(/^\*/, "", f); if (f == n) print $1 }' "$SUMS" | head -1)"
  [[ "$h" =~ ^[0-9a-f]{64}$ ]] || die "$name is not in $SUMS (both Apple silicon and Intel builds are needed)"
  printf '%s' "$h"
}
ARM="$(sum_of arm64)"; INTEL="$(sum_of x64)"

mkdir -p "$(dirname "$OUT")"
{
cat <<RUBY
cask "${TOKEN}" do
  arch arm: "arm64", intel: "x64"

  version "${VERSION}"
  sha256 arm:   "${ARM}",
         intel: "${INTEL}"

  # The gate serves official builds to registered users: the download needs a token.
  url "${GATE}/v1/downloads/Catalase-#{version}-mac-#{arch}.dmg",
      header: "Authorization: Bearer #{ENV.fetch("HOMEBREW_CATALASE_TOKEN", "")}"
  name "Catalase"
  desc "Local-first AI coding assistant"
  homepage "https://catalase.dev/"

  livecheck do
    url "${GATE}/version.json"
    strategy :json do |json|
      json["version"]
    end
  end

  depends_on macos: ">= :ventura"

  app "Catalase.app"
RUBY
if [[ $UNSIGNED -eq 1 ]]; then
cat <<'RUBY'

  # This build is not signed and notarized, so macOS would block its first launch.
  postflight do
    system_command "/usr/bin/xattr",
                   args: ["-dr", "com.apple.quarantine", "#{appdir}/Catalase.app"]
  end
RUBY
fi
cat <<'RUBY'

  zap trash: [
    "~/Library/Application Support/Catalase",
    "~/Library/Logs/Catalase",
    "~/Library/Preferences/dev.catalase.desktop.plist",
  ]

  caveats <<~EOS
    Official Catalase builds are for registered users. Register at https://catalase.dev/download.html,
    create a download token on the downloads page, and export it before installing:

      export HOMEBREW_CATALASE_TOKEN=<your token>
  EOS
end
RUBY
} > "$OUT"
echo "wrote $OUT (${TOKEN} ${VERSION})"
