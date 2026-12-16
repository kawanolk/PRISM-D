#!/usr/bin/env bash
# Build a universal (arm64 + x86_64) Astra.app for macOS 11+.
# Run from the repository root after `npm ci`:
#   bash scripts/build-macos.sh
# Output: dist/Astra.app and dist/Astra-macos.zip
# (if either already exists, a new numbered subdirectory of dist is used;
# scripts/bundle-macos.py prints the exact final paths).
set -euo pipefail

die() {
  echo "error: $*" >&2
  exit 1
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

[ "$(uname -s)" = "Darwin" ] || die "this script must run on macOS"
[ -f Cargo.toml ] && [ -f packaging/Info.plist ] || die "run from the Astra repository root"
[ -f packaging/Astra.ico ] || die "packaging/Astra.ico not found"
[ -f scripts/bundle-macos.py ] || die "scripts/bundle-macos.py not found"
[ -f THIRD_PARTY.md ] || die "THIRD_PARTY.md not found"
[ -f tests/smoke.cjs ] || die "tests/smoke.cjs not found"
[ -d node_modules ] || die "node_modules not found; run 'npm ci' first"

command -v node >/dev/null 2>&1 || die "Node.js is required"
command -v rustup >/dev/null 2>&1 || die "rustup is required"
command -v cargo >/dev/null 2>&1 || die "cargo is required (install via rustup)"
xcode-select -p >/dev/null 2>&1 || die "Xcode Command Line Tools are required (xcode-select --install)"
xcrun --find lipo >/dev/null 2>&1 || die "xcrun lipo not found (Xcode Command Line Tools)"
command -v codesign >/dev/null 2>&1 || die "codesign is required"
command -v python3 >/dev/null 2>&1 || die "python3 is required (Xcode Command Line Tools)"
command -v plutil >/dev/null 2>&1 || die "plutil is required"

plutil -lint packaging/Info.plist >/dev/null || die "packaging/Info.plist is invalid"

export MACOSX_DEPLOYMENT_TARGET=11.0

TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
case "$TARGET_DIR" in
  /*) ;;
  *) TARGET_DIR="$ROOT/$TARGET_DIR" ;;
esac

TARGETS=(aarch64-apple-darwin x86_64-apple-darwin)
rustup target add "${TARGETS[@]}"

for target in "${TARGETS[@]}"; do
  cargo build --locked --release --target "$target" --bin astra
  [ -f "$TARGET_DIR/$target/release/astra" ] || die "missing binary for $target"
done

# Temporary staging; only the universal binary and this mktemp directory are removed on exit.
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/astra-build.XXXXXX")"
[ -n "$STAGE" ] && [ -d "$STAGE" ] || die "failed to create staging directory"
UNIVERSAL="$STAGE/astra-universal"
cleanup() {
  rm -f -- "$UNIVERSAL"
  rmdir -- "$STAGE" 2>/dev/null || true
}
trap cleanup EXIT

xcrun lipo -create -output "$UNIVERSAL" \
  "$TARGET_DIR/aarch64-apple-darwin/release/astra" \
  "$TARGET_DIR/x86_64-apple-darwin/release/astra"
xcrun lipo "$UNIVERSAL" -verify_arch arm64 x86_64 || die "universal binary is missing an architecture"
xcrun lipo -info "$UNIVERSAL"

# Assemble Astra.app, ad hoc sign with codesign, verify --strict, smoke test the
# packaged binary (ephemeral project, no user data), zip and validate, then
# publish into dist without overwriting or deleting existing outputs.
python3 -I scripts/bundle-macos.py --binary "$UNIVERSAL" --out "$ROOT/dist"
