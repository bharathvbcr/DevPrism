#!/usr/bin/env bash
# Strictly collect all nine platform installers from downloaded build artifacts,
# verify every renamed file's SHA-256 digest matches its build-time manifest,
# write the combined SHA256SUMS.txt, and copy latest.json into the upload dir.
set -euo pipefail

ARTIFACTS_DIR="${1:?usage: ci-prepare-release.sh <artifacts-dir> <upload-dir> <latest-json>}"
UPLOAD_DIR="${2:?usage: ci-prepare-release.sh <artifacts-dir> <upload-dir> <latest-json>}"
LATEST_JSON="${3:?usage: ci-prepare-release.sh <artifacts-dir> <upload-dir> <latest-json>}"

if [ ! -f "$LATEST_JSON" ] || [ ! -s "$LATEST_JSON" ]; then
  echo "ERROR: latest.json not found or empty: $LATEST_JSON" >&2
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

lookup_manifest_sha256() {
  local manifest="$1"
  local target_name="$2"
  local line hash name
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [ -z "$line" ] && continue
    hash="${line%%  *}"
    name="${line#*  }"
    if [ "$name" = "$target_name" ]; then
      printf '%s' "$hash" | tr '[:upper:]' '[:lower:]'
      return 0
    fi
  done < "$manifest"
  return 1
}

mkdir -p "$UPLOAD_DIR"
COMBINED_MANIFEST="$UPLOAD_DIR/SHA256SUMS.txt"
: > "$COMBINED_MANIFEST"

collect_and_verify() {
  local artifact_subdir="$1"
  local pattern="$2"
  local dest_name="$3"

  local dir="$ARTIFACTS_DIR/$artifact_subdir"
  if [ ! -d "$dir" ]; then
    echo "ERROR: expected artifact directory missing: $dir" >&2
    exit 1
  fi

  local manifest
  manifest=$(find "$dir" -type f -name 'SHA256SUMS.txt' 2>/dev/null | sort | head -n 1 || true)
  if [ -z "$manifest" ] || [ ! -s "$manifest" ]; then
    echo "ERROR: build-time SHA256SUMS.txt manifest missing in $dir" >&2
    exit 1
  fi

  local match
  match=$(find "$dir" -type f -name "$pattern" ! -name '*.sig' 2>/dev/null | sort | head -n 1 || true)
  if [ -z "$match" ] || [ ! -s "$match" ]; then
    echo "ERROR: expected installer matching '$pattern' missing or empty in $dir" >&2
    exit 1
  fi

  local orig_name expected_sha dest_path actual_sha
  orig_name=$(basename "$match")
  if ! expected_sha=$(lookup_manifest_sha256 "$manifest" "$orig_name") || [ -z "$expected_sha" ]; then
    echo "ERROR: no build-time SHA-256 entry for '$orig_name' in $manifest" >&2
    exit 1
  fi

  dest_path="$UPLOAD_DIR/$dest_name"
  cp "$match" "$dest_path"
  actual_sha=$(compute_sha256 "$dest_path")

  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "ERROR: SHA-256 mismatch for $dest_name (from $orig_name):" >&2
    echo "  build-time manifest: $expected_sha" >&2
    echo "  renamed asset:       $actual_sha" >&2
    exit 1
  fi

  printf '%s  %s\n' "$actual_sha" "$dest_name" >> "$COMBINED_MANIFEST"
  echo "  OK  $dest_name ($actual_sha)"
}

echo "==> Verifying and collecting all 9 release installers:"
collect_and_verify desktop-macos "*.dmg" "DevPrism-macOS.dmg"
collect_and_verify desktop-macos "*.app.tar.gz" "DevPrism-macOS.app.tar.gz"
collect_and_verify desktop-macos-intel "*.dmg" "DevPrism-macOS-Intel.dmg"
collect_and_verify desktop-macos-intel "*.app.tar.gz" "DevPrism-macOS-Intel.app.tar.gz"
collect_and_verify desktop-windows "*-setup.exe" "DevPrism-Windows-setup.exe"
collect_and_verify desktop-windows "*.msi" "DevPrism-Windows.msi"
collect_and_verify desktop-linux "*.deb" "DevPrism-Linux.deb"
collect_and_verify desktop-linux "*.rpm" "DevPrism-Linux.rpm"
collect_and_verify desktop-linux "*.AppImage" "DevPrism-Linux.AppImage"

cp "$LATEST_JSON" "$UPLOAD_DIR/latest.json"

echo "==> Validating combined SHA256SUMS.txt:"
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$UPLOAD_DIR" && sha256sum -c SHA256SUMS.txt)
elif command -v shasum >/dev/null 2>&1; then
  (cd "$UPLOAD_DIR" && shasum -a 256 -c SHA256SUMS.txt)
fi

echo "==> Prepared release assets in $UPLOAD_DIR:"
ls -la "$UPLOAD_DIR"
