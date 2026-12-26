#!/usr/bin/env bash
# reinstall.sh — Build WhisperDesk from this checkout and replace the installed app (macOS).
# Usage: ./scripts/reinstall.sh [--skip-build] [--launch] [--delete-data]   (see --help)
#
# The new app is built, checked and copied next to the installed one before anything
# is replaced, so a failed build leaves the working installation as it was. User data
# is kept unless --delete-data is given.
set -euo pipefail

# ─── Colors ───────────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

info()  { echo -e "${BLUE}==>${NC} $1"; }
ok()    { echo -e "  ${GREEN}OK${NC}  $1"; }
warn()  { echo -e "  ${YELLOW}WARN${NC} $1"; }
die()   { echo -e "  ${RED}ERROR${NC} $1" >&2; exit 1; }

# ─── Paths ────────────────────────────────────────────────────────────────────
APP_NAME="WhisperDesk"
BUNDLE_ID="com.whisperdesk.app"
INSTALL_DIR="${WHISPERDESK_INSTALL_DIR:-/Applications}"
APP_BUNDLE="${INSTALL_DIR}/${APP_NAME}.app"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILT_APP="${ROOT}/src-tauri/target/release/bundle/macos/${APP_NAME}.app"
# What the app keeps for the user. Only --delete-data touches these.
DATA_PATHS=(
  "${HOME}/Library/Application Support/${BUNDLE_ID}" # database, models, settings, recordings
  "${HOME}/Library/Caches/${BUNDLE_ID}"
  "${HOME}/Library/Saved Application State/${BUNDLE_ID}.savedState"
  "${HOME}/Library/Preferences/${BUNDLE_ID}.plist"
)

usage() {
  cat <<EOF
Usage: ./scripts/reinstall.sh [options]

Build ${APP_NAME} from this checkout and replace ${APP_BUNDLE}
(macOS 13 or newer). The new app is built and checked first, and the installed one
is replaced only when that succeeded. Your data (database, models, settings and
recordings) is kept.

Options:
  --skip-build    Install the app already built in src-tauri/target, without building.
  --launch        Open the app after installing it.
  --delete-data   After installing, also delete all user data. This cannot be undone:
$(printf '                    %s\n' "${DATA_PATHS[@]}")
  --keep-data     Keep user data. This is the default.
  -h, --help      Show this help.

Environment:
  WHISPERDESK_INSTALL_DIR   Folder to install into (default: /Applications).
EOF
}

# ─── Flags ────────────────────────────────────────────────────────────────────
DELETE_DATA=false
KEEP_DATA=false
SKIP_BUILD=false
LAUNCH_AFTER=false

for arg in "$@"; do
  case "$arg" in
    --delete-data) DELETE_DATA=true ;;
    --keep-data)   KEEP_DATA=true ;;
    --skip-build)  SKIP_BUILD=true ;;
    --launch)      LAUNCH_AFTER=true ;;
    -h | --help)   usage; exit 0 ;;
    *) die "Unknown flag: $arg (see --help)" ;;
  esac
done
if [ "$DELETE_DATA" = true ] && [ "$KEEP_DATA" = true ]; then
  die "--delete-data and --keep-data contradict each other."
fi

# ─── Checks before anything is done ───────────────────────────────────────────
OS="$(uname -s)"
[ "$OS" = "Darwin" ] ||
  die "This script supports macOS only (this system is ${OS}). Elsewhere, install a release build."
MACOS_VERSION="$(sw_vers -productVersion)"
MACOS_MAJOR="${MACOS_VERSION%%.*}"
case "$MACOS_MAJOR" in
  "" | *[!0-9]*) die "Could not read the macOS version: ${MACOS_VERSION}" ;;
esac
[ "$MACOS_MAJOR" -ge 13 ] || die "${APP_NAME} needs macOS 13 or newer (this is ${MACOS_VERSION})."

[ -f "${ROOT}/src-tauri/tauri.conf.json" ] || die "Not a ${APP_NAME} checkout: ${ROOT}"
[ -d "$INSTALL_DIR" ] && [ -w "$INSTALL_DIR" ] ||
  die "Cannot write to ${INSTALL_DIR}. Set WHISPERDESK_INSTALL_DIR to a folder you can write to."
# Make it absolute: the build below runs from another folder.
INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
APP_BUNDLE="${INSTALL_DIR}/${APP_NAME}.app"
if [ -L "$APP_BUNDLE" ] || { [ -e "$APP_BUNDLE" ] && [ ! -d "$APP_BUNDLE" ]; }; then
  die "${APP_BUNDLE} is not an application folder, so it will not be replaced."
fi
if [ "$DELETE_DATA" = true ]; then
  case "${HOME:-}" in
    /?*) ;;
    *) die "HOME is not set to a folder, so no data will be deleted." ;;
  esac
fi

# ─── Say what will happen ─────────────────────────────────────────────────────
info "${APP_NAME} will be installed at ${APP_BUNDLE}"
if [ -d "$APP_BUNDLE" ]; then
  echo "  The app there now is removed, after the new one is ready."
fi
if [ "$DELETE_DATA" = true ]; then
  warn "--delete-data: after installing, this user data is deleted for good:"
  for path in "${DATA_PATHS[@]}"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      echo "         ${path}"
    else
      echo "         ${path} (not present)"
    fi
  done
else
  echo "  Your data is kept: ${DATA_PATHS[0]}"
fi

# ─── Build ────────────────────────────────────────────────────────────────────
if [ "$SKIP_BUILD" = true ]; then
  warn "--skip-build: installing the existing build"
else
  command -v cargo >/dev/null 2>&1 || export PATH="$HOME/.cargo/bin:$PATH"
  cd "$ROOT"

  info "Installing npm dependencies"
  npm ci --loglevel=error || die "npm ci failed. The installed app and your data were not touched."

  info "Building the app (this takes a while)"
  # ggml-metal needs libclang_rt: the link flags CI and docs/INSTALLATION.md use.
  CLANG_RT_DIR="$(xcrun clang -print-runtime-dir)" ||
    die "xcrun failed; install the Xcode Command Line Tools. Nothing was changed."
  # The encoded form keeps a toolchain path with spaces in one argument.
  SEP=$'\037'
  # Remove the last build's output, so that only this build can pass the check below.
  if [ -e "$BUILT_APP" ]; then
    echo "  Removing the previous build output: ${BUILT_APP}"
    rm -rf "$BUILT_APP"
  fi
  # Updater artifacts are signed with the private release key, and the Tauri CLI
  # fails without it. Switching them off leaves the .app, which needs no key.
  CARGO_ENCODED_RUSTFLAGS="-C${SEP}link-arg=-L${CLANG_RT_DIR}${SEP}-C${SEP}link-arg=-lclang_rt.osx" \
    MACOSX_DEPLOYMENT_TARGET="13.0" \
    npx tauri build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}' ||
    die "tauri build failed. The installed app and your data were not touched."
  ok "Built"
fi

# ─── Check the build ──────────────────────────────────────────────────────────
# True for a complete WhisperDesk bundle; sets APP_PROCESS to the name it runs as.
APP_PROCESS=""
is_app() {
  local plist="$1/Contents/Info.plist" id
  [ -f "$plist" ] || return 1
  id="$(plutil -extract CFBundleIdentifier raw -o - "$plist" 2>/dev/null)" || return 1
  [ "$id" = "$BUNDLE_ID" ] || return 1
  APP_PROCESS="$(plutil -extract CFBundleExecutable raw -o - "$plist" 2>/dev/null)" || return 1
  [ -n "$APP_PROCESS" ] && [ -x "$1/Contents/MacOS/$APP_PROCESS" ]
}

info "Checking the build"
is_app "$BUILT_APP" ||
  die "No complete ${APP_NAME}.app at ${BUILT_APP} (build without --skip-build). Nothing was changed."
ok "$BUILT_APP"

# ─── Copy the new app next to the installed one ───────────────────────────────
STAGE_DIR=""
PREVIOUS_APP=""
cleanup() {
  # Stopped between the two moves below: put the old app back.
  if [ -n "$PREVIOUS_APP" ] && [ -d "$PREVIOUS_APP" ] && [ ! -e "$APP_BUNDLE" ]; then
    if ! mv "$PREVIOUS_APP" "$APP_BUNDLE"; then
      warn "The old app is still at ${PREVIOUS_APP}; move it back by hand."
      return
    fi
    warn "Put the previous ${APP_NAME}.app back"
  fi
  if [ -n "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

info "Copying the new app into ${INSTALL_DIR}"
STAGE_DIR="$(mktemp -d "${INSTALL_DIR}/.${APP_NAME}.install.XXXXXX")" ||
  die "Cannot write to ${INSTALL_DIR}. Nothing was changed."
STAGED_APP="${STAGE_DIR}/${APP_NAME}.app"
ditto "$BUILT_APP" "$STAGED_APP" || die "Copying failed. The installed app was not touched."
is_app "$STAGED_APP" || die "The copy is incomplete. The installed app was not touched."

# ─── Quit the running app ─────────────────────────────────────────────────────
info "Quitting ${APP_NAME} (if running)"
if pgrep -x "$APP_PROCESS" >/dev/null 2>&1; then
  pkill -x "$APP_PROCESS" 2>/dev/null || true
  tries=0
  while pgrep -x "$APP_PROCESS" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -le 20 ] ||
      die "${APP_NAME} is still running. Quit it and run this again. Nothing was changed."
    sleep 0.5
  done
  ok "Quit"
else
  ok "Not running"
fi

# ─── Replace the installed app ────────────────────────────────────────────────
info "Installing"
if [ -d "$APP_BUNDLE" ]; then
  echo "  Removing the old app: ${APP_BUNDLE}"
  PREVIOUS_APP="${STAGE_DIR}/previous.app"
  mv "$APP_BUNDLE" "$PREVIOUS_APP" ||
    die "Could not move the old app: is it owned by another user, or does Terminal lack the App Management permission? Nothing was changed."
fi
mv "$STAGED_APP" "$APP_BUNDLE" || die "Could not move the new app into place."
PREVIOUS_APP=""
# The new app is in place by now, so a leftover is only worth a warning.
rm -rf "$STAGE_DIR" || warn "Could not remove ${STAGE_DIR}; delete it by hand."
STAGE_DIR=""
ok "Installed ${APP_BUNDLE}"

# Register with Launch Services so macOS recognizes the new version
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [ -f "$LSREGISTER" ]; then
  "$LSREGISTER" -f "$APP_BUNDLE" 2>/dev/null || true
fi

# ─── Delete user data (only when asked) ───────────────────────────────────────
if [ "$DELETE_DATA" = true ]; then
  info "Deleting user data (--delete-data)"
  for path in "${DATA_PATHS[@]}"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      echo "  Deleting ${path}"
      rm -rf "$path"
    fi
  done
  ok "User data deleted"
fi

# ─── Launch (optional) ────────────────────────────────────────────────────────
if [ "$LAUNCH_AFTER" = true ]; then
  info "Launching ${APP_NAME}"
  open "$APP_BUNDLE"
  ok "Launched"
fi

# ─── Done ─────────────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}All done!${NC} ${APP_NAME} is installed at ${APP_BUNDLE}"
if [ "$LAUNCH_AFTER" = false ]; then
  echo "  Run:  open \"${APP_BUNDLE}\""
fi
