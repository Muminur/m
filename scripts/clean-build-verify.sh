#!/usr/bin/env bash
# clean-build-verify.sh — Rebuild WhisperDesk from a clean tree and run every check.
#
# Usage: ./scripts/clean-build-verify.sh
#
# Removes node_modules, dist and old bundles, reinstalls the locked dependencies,
# runs the frontend and Rust checks, builds the app without updater signing and
# runs the Playwright specs (they need `npx playwright install chromium` once, or
# PW_CHANNEL=msedge). Every check runs even after an earlier one has failed, and
# the exit status is non-zero if any of them did.
set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m'

PASS=0
FAIL=0
FAILED=""

# check <name> <folder> <command> [args...]
check() {
  local name="$1" dir="$2"
  shift 2
  echo -e "\n${BLUE}==>${NC} ${name}"
  if (cd "$dir" && "$@"); then
    echo -e "  ${GREEN}PASS${NC} ${name}"
    PASS=$((PASS + 1))
  else
    echo -e "  ${RED}FAIL${NC} ${name}"
    FAIL=$((FAIL + 1))
    FAILED="${FAILED}  - ${name}\n"
  fi
}

build_app() {
  if [ "$(uname -s)" = "Darwin" ]; then
    # The link flags CI and docs/INSTALLATION.md use: ggml-metal needs libclang_rt.
    local clang_rt sep=$'\037'
    clang_rt="$(xcrun clang -print-runtime-dir)" || return 1
    # The encoded form keeps a toolchain path with spaces in one argument.
    export CARGO_ENCODED_RUSTFLAGS="-C${sep}link-arg=-L${clang_rt}${sep}-C${sep}link-arg=-lclang_rt.osx"
    export MACOSX_DEPLOYMENT_TARGET="13.0"
  fi
  # Updater artifacts need the private release key to be signed, so leave them out.
  npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
}

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -f "$ROOT/src-tauri/tauri.conf.json" ]; then
  echo "Not a WhisperDesk checkout: $ROOT" >&2
  exit 1
fi

command -v cargo >/dev/null 2>&1 || export PATH="$HOME/.cargo/bin:$PATH"
# A missing tool must fail its check, not be downloaded by npx at whatever version
# is newest.
export npm_config_yes=false

check "Remove old build outputs" "$ROOT" \
  rm -rf node_modules dist src-tauri/target/debug/bundle src-tauri/target/release/bundle
check "npm ci" "$ROOT" npm ci
check "tsc --noEmit" "$ROOT" npx tsc --noEmit
check "eslint" "$ROOT" npx eslint . --max-warnings 0
check "vitest" "$ROOT" npx vitest run
check "prettier --check" "$ROOT" npx prettier --check .
check "cargo fmt --check" "$ROOT/src-tauri" cargo fmt --all -- --check
check "cargo clippy" "$ROOT/src-tauri" cargo clippy --all-targets --all-features -- -D warnings
check "cargo test --lib" "$ROOT/src-tauri" cargo test --lib -- --test-threads=4
check "tauri build" "$ROOT" build_app
check "playwright test" "$ROOT" npx playwright test --reporter=list

echo ""
echo -e "${BLUE}═══════════════════════════════════════${NC}"
echo -e "  ${GREEN}PASS: ${PASS}${NC}  ${RED}FAIL: ${FAIL}${NC}"
echo -e "${BLUE}═══════════════════════════════════════${NC}"

if [ "$FAIL" -gt 0 ]; then
  echo -e "\n${RED}RESULT: FAIL${NC} — these checks failed:"
  printf '%b' "$FAILED"
  exit 1
fi
echo -e "\n${GREEN}RESULT: PASS${NC} — all checks passed."
