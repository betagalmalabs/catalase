#!/usr/bin/env bash
# Uploads a build's release files to the STAGING bucket and records a digest of exactly what it uploaded.
#
#   release/stage.sh --dir <folder> --prefix <windows|linux|mac-arm64|mac-x64> --digest-out <file> [--no-feeds] [--dry-run]
#
# Needs the AWS CLI and, in the environment (an R2 token limited to the staging bucket, never the release bucket):
#   R2_ACCOUNT_ID  R2_STAGING_BUCKET  AWS_ACCESS_KEY_ID  AWS_SECRET_ACCESS_KEY  and GITHUB_RUN_ID (CI sets it)
#
# Files go to s3://<staging bucket>/staging/<run id>/<prefix>/. The publish job downloads that prefix, recomputes
# release/manifest-digest.sh over it and refuses to publish on any difference. The digest also goes to --digest-out,
# which CI uploads as a small artifact (a hash, not an installer).
set -euo pipefail
DIR=""; PREFIX=""; OUT=""; FEEDS=1; DRY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) DIR="${2:?}"; shift 2 ;;
    --prefix) PREFIX="${2:?}"; shift 2 ;;
    --digest-out) OUT="${2:?}"; shift 2 ;;
    --no-feeds) FEEDS=0; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
die() { echo "error: $*" >&2; exit 1; }
[[ -d "$DIR" ]] || die "--dir must be the folder with the build output"
DIR="$(cd "$DIR" && pwd)"
[[ "$PREFIX" =~ ^(windows|linux|mac-arm64|mac-x64)$ ]] || die "--prefix must be windows, linux, mac-arm64 or mac-x64"
[[ -n "$OUT" ]] || die "--digest-out is required"
for v in R2_ACCOUNT_ID R2_STAGING_BUCKET GITHUB_RUN_ID; do [[ -n "${!v:-}" ]] || die "$v is not set"; done
if [[ $DRY -eq 0 ]]; then
  command -v aws >/dev/null || die "the AWS CLI is required"
  for v in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do [[ -n "${!v:-}" ]] || die "$v is not set"; done
fi
START="$PWD"
export AWS_DEFAULT_REGION=auto AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FLAG=(); [[ $FEEDS -eq 0 ]] && FLAG=(--no-feeds)

# The files this build stages: the same list the digest covers, so nothing is uploaded that the digest does not name.
DIGEST="$(bash "$HERE/manifest-digest.sh" "$DIR" ${FLAG[@]+"${FLAG[@]}"})"
cd "$DIR"
shopt -s nullglob nocaseglob
pats=(*.exe *.dmg *.zip *.AppImage *.deb *.rpm *.blockmap); [[ $FEEDS -eq 1 ]] && pats+=(*.yml)
# Each file once (the case-insensitive globs can match a name twice). A newline-separated list, not an
# associative array: macOS ships bash 3.2, which has no declare -A.
seen=$'\n'; nseen=0
for f in "${pats[@]}"; do
  [[ -f "$f" && "$f" != builder-debug.yml && "$seen" != *$'\n'"$f"$'\n'* ]] || continue
  seen+="$f"$'\n'; nseen=$((nseen + 1))
  dest="s3://${R2_STAGING_BUCKET}/staging/${GITHUB_RUN_ID}/${PREFIX}/${f}"
  if [[ $DRY -eq 1 ]]; then echo "+ aws s3 cp $f $dest"; else
    aws --endpoint-url "https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com" s3 cp "$f" "$dest" --no-progress
  fi
done
cd "$START"
mkdir -p "$(dirname "$OUT")"
printf '%s\n' "$DIGEST" > "$OUT"
echo "staged ${nseen} file(s) as ${PREFIX}; digest $DIGEST"
