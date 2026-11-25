#!/usr/bin/env bash
# Installs a pinned gitleaks release into the directory given as $1 (default
# ./.gitleaks-bin), after verifying its SHA-256. Shared by every workflow that
# scans, so the version and checksum live in one place.
set -euo pipefail

VERSION="8.28.0"
SHA256_LINUX_X64="a65b5253807a68ac0cafa4414031fd740aeb55f54fb7e55f386acb52e6a840eb"

dest="${1:-.gitleaks-bin}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
archive="gitleaks_${VERSION}_linux_x64.tar.gz"

curl -sfL --retry 3 -o "$tmp/$archive" \
  "https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${archive}"
echo "${SHA256_LINUX_X64}  $tmp/$archive" | sha256sum -c -
mkdir -p "$dest"
tar -xzf "$tmp/$archive" -C "$dest" gitleaks
echo "gitleaks ${VERSION} installed in $dest"
