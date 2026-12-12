#!/usr/bin/env bash
# Verify all expected standalone and updater bundles exist for a platform build
# and record their SHA-256 digests in <bundle-dir>/SHA256SUMS.txt.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLATFORM="${1:?usage: ci-verify-bundles.sh <windows|macos|macos-intel|linux> <rust-target>}"
TARGET="${2:?usage: ci-verify-bundles.sh <platform> <rust-target>}"

BUNDLE="${BUNDLE_DIR:-$ROOT/apps/desktop/src-tauri/target/$TARGET/release/bundle}"
MANIFEST="$BUNDLE/SHA256SUMS.txt"

if [ ! -d "$BUNDLE" ]; then
  echo "ERROR: bundle directory does not exist for $PLATFORM ($TARGET): $BUNDLE" >&2
  exit 1
fi

compute_sha256() {
  local file="$1"
  local digest=""
  if command -v sha256sum >/dev/null 2>&1; then
    digest=$(sha256sum "$file" | awk '{print $1}' | tr -d '\r')
  elif command -v shasum >/dev/null 2>&1; then
    digest=$(shasum -a 256 "$file" | awk '{print $1}' | tr -d '\r')
  else
    echo "ERROR: neither sha256sum nor shasum is available." >&2
    exit 1
  fi

  if [[ ! "$digest" =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "ERROR: invalid SHA-256 digest computed for $file: '$digest'" >&2
    exit 1
  fi

  printf '%s' "$digest" | tr '[:upper:]' '[:lower:]'
}

case "$PLATFORM" in
  windows)
    EXPECTED_SPECS=(
      "nsis_exe:*-setup.exe"
      "msi:*.msi"
    )
    ;;
  macos|macos-intel)
    EXPECTED_SPECS=(
      "dmg:*.dmg"
      "updater_tarball:*.app.tar.gz"
    )
    ;;
  linux)
    EXPECTED_SPECS=(
      "deb:*.deb"
      "rpm:*.rpm"
      "appimage:*.AppImage"
    )
    ;;
  *)
    echo "ERROR: unknown platform: $PLATFORM" >&2
    exit 1
    ;;
esac

MISSING=0
FOUND_FILES=()

for spec in "${EXPECTED_SPECS[@]}"; do
  label="${spec%%:*}"
  pattern="${spec#*:}"
  match=$(find "$BUNDLE" -type f -name "$pattern" ! -name '*.sig' 2>/dev/null | sort | head -n 1 || true)
  if [ -z "$match" ] || [ ! -s "$match" ]; then
    echo "ERROR: missing or empty expected $label bundle ($pattern) for $PLATFORM under $BUNDLE" >&2
    MISSING=1
  else
    FOUND_FILES+=("$match")
  fi
done

if [ "$MISSING" -ne 0 ]; then
  echo "ERROR: bundle verification failed for $PLATFORM ($TARGET)." >&2
  exit 1
fi

: > "$MANIFEST"
echo "==> Verified bundles for $PLATFORM ($TARGET):"
for file in "${FOUND_FILES[@]}"; do
  digest=$(compute_sha256 "$file")
  filename=$(basename "$file")
  printf '%s  %s\n' "$digest" "$filename" >> "$MANIFEST"
  echo "  $digest  $filename"
done

echo "==> Wrote build-time checksum manifest: $MANIFEST"
