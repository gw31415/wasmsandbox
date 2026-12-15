#!/bin/sh
# Fetches wasi-sdk into $DEST (mounted at /toolchain in the box). Runs on the host, with network.
set -eu
: "${DEST:?}" "${ARCH:?}"
SDK=25
case "$ARCH" in
  aarch64) A=arm64; SUM=47fccad8b2498f2239e05e1115c3ffc652bf37e7de2f88fb64b2d663c976ce2d ;;
  x86_64) A=x86_64; SUM=52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c ;;
  *) echo "unsupported architecture: $ARCH" >&2; exit 1 ;;
esac
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
curl -fsSL -o "$TMP/sdk.tar.gz" "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-$SDK/wasi-sdk-$SDK.0-$A-linux.tar.gz"
echo "$SUM  $TMP/sdk.tar.gz" | sha256sum -c -
tar xzf "$TMP/sdk.tar.gz" -C "$DEST" --strip-components=1
