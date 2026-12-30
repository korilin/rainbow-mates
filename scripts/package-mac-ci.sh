#!/bin/bash
set -euo pipefail
set +x
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || exit 1
: "${RAINBOW_CERTIFICATE_BASE64:?missing signing archive}" "${RAINBOW_P12_PASSWORD:?missing password}"
archive=$RAINBOW_CERTIFICATE_BASE64
pass=$RAINBOW_P12_PASSWORD
unset RAINBOW_CERTIFICATE_BASE64 RAINBOW_P12_PASSWORD
tmp=$(mktemp -d "$RUNNER_TEMP/rainbow.XXXXXXXX")
chain="$tmp/build.keychain-db"
original=()
while IFS= read -r path; do
  [[ -n "$path" ]] && original+=("$path")
done < <(/usr/bin/security list-keychains -d user | sed -E 's/^[[:space:]]*"//; s/"$//')
cleanup() {
  if [[ ${#original[@]} -gt 0 ]]; then /usr/bin/security list-keychains -d user -s "${original[@]}"; fi
  if [[ -f "$chain" ]]; then /usr/bin/security delete-keychain "$chain"; fi
  for item in "$tmp/identity.p12" "$tmp/restore"; do
    if [[ -f "$item" ]]; then unlink "$item"; fi
  done
  rmdir "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
printf '%s' "$archive" | /usr/bin/base64 -D > "$tmp/identity.p12"
unset archive
node --input-type=module -e '
  import { signingIdentity, checkArchive } from "./scripts/prepare-signing.mjs"
  await checkArchive(process.argv[1], await signingIdentity())
' "$tmp/identity.p12"
/usr/bin/swiftc scripts/import-signing.swift -o "$tmp/restore"
password=$(/usr/bin/openssl rand -hex 32)
[[ ${#original[@]} -gt 0 ]] || exit 1
/usr/bin/security create-keychain -p "$password" "$chain"
/usr/bin/security list-keychains -d user -s "$chain" "${original[@]}"
/usr/bin/security unlock-keychain -p "$password" "$chain"
printf '%s' "$pass" | "$tmp/restore" "$tmp/identity.p12" "$chain" --stdin
unset pass
unlink "$tmp/identity.p12"
/usr/bin/security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$chain" >/dev/null
unset password
RAINBOW_SIGNING_KEYCHAIN="$chain" node scripts/package-mac.mjs
