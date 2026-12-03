#!/usr/bin/env bash
# Publishes a built release to the private R2 bucket behind the gate (Catalase-Website repo, services/gate). CI runs it; you can too.
#
#   release/publish-r2.sh --dir <artifacts> --label 1.0.0-Alpha.6 [--version 1.0.0-alpha.6] [--dry-run]
#
# Needs the AWS CLI and these in the environment (R2 token limited to the one bucket):
#   R2_ACCOUNT_ID  R2_BUCKET  AWS_ACCESS_KEY_ID  AWS_SECRET_ACCESS_KEY
#
# Order matters. Installers go first (immutable, checked against what is already there), feeds go LAST, so no user
# is ever pointed at a file that is not there yet. A published version is never overwritten: a rebuild bumps the
# -channel.N counter (release/VERSIONING.md), so an object that exists with a different size is an error.
#
#   files/<name>              installers, blockmaps, checksums (long cache)
#   feeds/<name>.yml          update feeds: alpha.yml, alpha-linux.yml, beta*.yml, latest*.yml (60 s cache)
#   meta/downloads.json       what the gate's download page lists
#   meta/version.json         {"version":"1.0.0-alpha.6"} and nothing else, served publicly by the gate at /version.json
set -euo pipefail

DIR=""; LABEL=""; VERSION=""; DRY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)   DIR="${2:?}"; shift 2 ;;
    --label) LABEL="${2:?}"; shift 2 ;;
    --version) VERSION="${2:?}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
die() { echo "error: $*" >&2; exit 1; }
[[ -d "$DIR" ]] || die "--dir must be the folder with the build artifacts"
[[ -n "$LABEL" ]] || die "--label is required (the display name, for example 1.0.0-Alpha.6)"
for v in R2_ACCOUNT_ID R2_BUCKET; do [[ -n "${!v:-}" ]] || die "$v is not set"; done
if [[ $DRY -eq 0 ]]; then command -v aws >/dev/null || die "the AWS CLI is required"; for v in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do [[ -n "${!v:-}" ]] || die "$v is not set"; done; fi

export AWS_DEFAULT_REGION=auto
EP="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
s3() { if [[ $DRY -eq 1 ]]; then echo "+ aws $*"; else aws --endpoint-url "$EP" "$@"; fi; }

shopt -s nullglob nocaseglob
FILES=("$DIR"/*.exe "$DIR"/*.AppImage "$DIR"/*.deb "$DIR"/*.rpm "$DIR"/*.blockmap "$DIR"/*.dmg "$DIR"/*.zip)
FEEDS=(); for f in "$DIR"/*.yml; do [[ "$(basename "$f")" == builder-debug.yml ]] || FEEDS+=("$f"); done
shopt -u nocaseglob
[[ ${#FILES[@]} -gt 0 ]] || die "no installers in $DIR"
[[ ${#FEEDS[@]} -gt 0 ]] || die "no update feed (*.yml) in $DIR. Was the build made with CATALASE_UPDATE_URL set?"
# One naming rule for every OS (apps/desktop/scripts/artifact-names.js); also holds a manual Mac release to it.
NAMES_JS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/apps/desktop/scripts/artifact-names.js"
if command -v node >/dev/null && [[ -f "$NAMES_JS" ]]; then
  node "$NAMES_JS" "$DIR" --version "${VERSION:-$(printf '%s' "$LABEL" | tr 'A-Z' 'a-z')}" || die "file names break the convention (see above)"
else
  echo "warning: node or $NAMES_JS not found, skipping the file-name check" >&2
fi
for f in "${FILES[@]}" "${FEEDS[@]}"; do
  n="$(basename "$f")"; [[ "$n" =~ ^[A-Za-z0-9._-]+$ ]] || die "unsafe file name: $n (the gate serves only letters, digits, . _ -)"
done

echo "==> Installers"
for f in "${FILES[@]}"; do
  n="$(basename "$f")"; size="$(stat -c %s "$f" 2>/dev/null || stat -f %z "$f")"
  if [[ $DRY -eq 0 ]]; then
    remote="$(aws --endpoint-url "$EP" s3api head-object --bucket "$R2_BUCKET" --key "files/$n" --query ContentLength --output text 2>/dev/null || true)"
    if [[ -n "$remote" && "$remote" != None ]]; then
      [[ "$remote" == "$size" ]] || die "files/$n already exists with a different size. A published version is immutable: bump the -channel.N counter."
      echo "skip (already uploaded): $n"; continue
    fi
  fi
  s3 s3 cp "$f" "s3://$R2_BUCKET/files/$n" --cache-control "public, max-age=31536000, immutable" --no-progress
done

echo "==> Checksums and download list"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
( cd "$DIR" && sha256sum $(for f in "${FILES[@]}"; do basename "$f"; done) ) > "$TMP/SHA256SUMS-$LABEL.txt"
s3 s3 cp "$TMP/SHA256SUMS-$LABEL.txt" "s3://$R2_BUCKET/files/SHA256SUMS-$LABEL.txt" --no-progress
{
  printf '{"schemaVersion":1,"label":"%s","files":[' "$LABEL"
  sep=""; for f in "${FILES[@]}"; do
    n="$(basename "$f")"; [[ "$n" == *.blockmap || "$n" == *.zip ]] && continue
    printf '%s{"name":"%s","size":%s}' "$sep" "$n" "$(stat -c %s "$f" 2>/dev/null || stat -f %z "$f")"; sep=","
  done
  printf ']}\n'
} > "$TMP/downloads.json"
s3 s3 cp "$TMP/downloads.json" "s3://$R2_BUCKET/meta/downloads.json" --content-type application/json --cache-control "max-age=60" --no-progress

echo "==> Feeds (last)"
for f in "${FEEDS[@]}"; do
  s3 s3 cp "$f" "s3://$R2_BUCKET/feeds/$(basename "$f")" --content-type "text/yaml" --cache-control "private, max-age=60" --no-progress
done

echo "==> version.json (the version, nothing else)"
# The version is the package.json version (1.0.0-alpha.6); the label is its display form (1.0.0-Alpha.6).
VERSION="${VERSION:-$(printf '%s' "$LABEL" | tr 'A-Z' 'a-z')}"
[[ "$VERSION" =~ ^[0-9A-Za-z.+-]{1,64}$ ]] || die "unsafe version: $VERSION"
printf '{"version":"%s"}\n' "$VERSION" > "$TMP/version.json"
s3 s3 cp "$TMP/version.json" "s3://$R2_BUCKET/meta/version.json" --content-type application/json --cache-control "max-age=300" --no-progress
echo "Published $LABEL"
