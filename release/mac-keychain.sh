#!/usr/bin/env bash
# Puts the Developer ID certificate in a temporary keychain for a CI build, and removes it afterwards.
#
#   MAC_CERT_P12=<base64 .p12> MAC_CERT_PASSWORD=<password> release/mac-keychain.sh import
#   release/mac-keychain.sh delete
#
# For GitHub-hosted macOS runners, which are discarded after the job; the delete step still runs so a
# self-hosted Mac is left clean. The keychain lives in $RUNNER_TEMP and is never the login keychain.
set -euo pipefail
TMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
KC="$TMP/catalase-build.keychain-db"
case "${1:-}" in
  import)
    : "${MAC_CERT_P12:?MAC_CERT_P12 (the certificate, base64) is not set}" "${MAC_CERT_PASSWORD:?MAC_CERT_PASSWORD is not set}"
    PW="$(uuidgen)"
    printf '%s' "$MAC_CERT_P12" | base64 --decode > "$TMP/catalase-cert.p12"
    security create-keychain -p "$PW" "$KC"
    security set-keychain-settings -lut 21600 "$KC"
    security unlock-keychain -p "$PW" "$KC"
    security import "$TMP/catalase-cert.p12" -k "$KC" -P "$MAC_CERT_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security
    rm -f "$TMP/catalase-cert.p12"
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$PW" "$KC" >/dev/null
    # shellcheck disable=SC2046
    security list-keychains -d user -s "$KC" $(security list-keychains -d user | tr -d '"')
    security find-identity -v -p codesigning "$KC" | grep -q "Developer ID Application" || { echo "error: no 'Developer ID Application' identity in the certificate" >&2; exit 1; }
    echo "Certificate imported."
    ;;
  delete)
    security delete-keychain "$KC" 2>/dev/null || true
    rm -f "$TMP/catalase-cert.p12"
    echo "Keychain removed."
    ;;
  *) echo "usage: mac-keychain.sh import|delete" >&2; exit 2 ;;
esac
