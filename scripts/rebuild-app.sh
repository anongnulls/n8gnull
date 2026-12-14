#!/usr/bin/env bash
set -euo pipefail

# Build, verify, atomically install, and launch /Applications/n8gnull.app
# from the local n8gnull working tree.
#
# Usage:
#   bash scripts/rebuild-app.sh [--skip-build | --install-built] [--no-launch] [--check] [--arch arm64|x64]

export PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${N8GNULL_APP_INSTALL_DIR:-/Applications}"
APP_DST="$INSTALL_DIR/n8gnull.app"
APP_BUNDLE_ID="dev.n8gnull.app"
STATE_DIR="${N8GNULL_HOME:-$HOME/.n8gnull}/state"
APP_PREV="$STATE_DIR/n8gnull.app.prev"

INSTALL_BUILT=0
SKIP_BUILD=0
NO_LAUNCH=0
RUN_CHECK=0
ARCH=""

usage() {
  cat <<'EOF'
Usage: bash scripts/rebuild-app.sh [options]

Rebuilds n8gnull.app from the local n8gnull repository, verifies its code signature,
gracefully quits any running instance, atomically installs into /Applications/n8gnull.app,
refreshes LaunchServices, and launches the new app.

Options:
  --install-built    Use the already packaged app in release/ without rebuilding
  --skip-build       Skip pnpm build; repackage and reinstall existing dist/ outputs
  --no-launch        Install without opening the app afterward
  --check            Run pnpm typecheck before building the app bundle
  --arch arm64|x64   Target macOS architecture (default: host arch)
  -h, --help         Show this help message

Set N8GNULL_APP_INSTALL_DIR to install a separate copy in an empty location.
This mode never replaces, stops, registers or launches an app.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --install-built) INSTALL_BUILT=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --no-launch) NO_LAUNCH=1; shift ;;
    --check) RUN_CHECK=1; shift ;;
    --arch)
      if [ $# -lt 2 ]; then
        echo "error: --arch requires a value (arm64 or x64)" >&2
        exit 2
      fi
      ARCH="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "error: n8gnull.app rebuild is only supported on macOS" >&2
  exit 1
fi

if [[ "$INSTALL_BUILT" == 1 && "$SKIP_BUILD" == 1 ]]; then
  echo "error: use only one of --install-built and --skip-build" >&2
  exit 2
fi

if [[ -n "${N8GNULL_APP_INSTALL_DIR:-}" && ( -e "$APP_DST" || -L "$APP_DST" ) ]]; then
  echo "error: refusing to replace $APP_DST" >&2
  exit 1
fi

if [ -z "$ARCH" ]; then
  case "$(uname -m)" in
    arm64) ARCH="arm64" ;;
    x86_64) ARCH="x64" ;;
    *)
      echo "error: unsupported macOS architecture '$(uname -m)'" >&2
      exit 1
      ;;
  esac
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "error: pnpm not found in PATH ($PATH)" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "error: node not found in PATH ($PATH)" >&2
  exit 1
fi

APP_SRC="$ROOT/release/n8gnull.app"

GIT_SHA="$(git -C "$ROOT" rev-parse --short=10 HEAD 2>/dev/null || echo dev)"
DIRTY=""
if ! git -C "$ROOT" diff --quiet 2>/dev/null || ! git -C "$ROOT" diff --cached --quiet 2>/dev/null; then
  DIRTY="+dirty"
fi

echo "==> [n8gnull rebuild] repo=${ROOT} rev=${GIT_SHA}${DIRTY} arch=${ARCH}"

if [ "$RUN_CHECK" = "1" ]; then
  echo "==> [1/5] Running typecheck..."
  (cd "$ROOT" && pnpm typecheck)
fi

# ---------------------------------------------------------------------------
# Step 1: Build & package n8gnull.app BEFORE touching any running app
# ---------------------------------------------------------------------------
if [[ "$INSTALL_BUILT" == 1 ]]; then
  echo "==> [1/5] Using $APP_SRC"
else
  PACK_ARGS=(--dir-only)
  if [ "$SKIP_BUILD" = "1" ]; then
    PACK_ARGS+=(--skip-build)
    echo "==> [1/5] Repackaging n8gnull.app (--skip-build)..."
  else
    echo "==> [1/5] Building & packaging native n8gnull.app (web + server + scriptc + WKWebView + Assets.car)..."
  fi

  (cd "$ROOT" && node scripts/package-macos-release.mjs "${PACK_ARGS[@]}")
fi

if [ ! -d "$APP_SRC" ]; then
  echo "error: packaged app bundle not found at $APP_SRC" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Step 2: Verify a staged copy before any change to the installed app.
# ---------------------------------------------------------------------------
mkdir -p "$INSTALL_DIR"
APP_STAGE="$(mktemp -d "$INSTALL_DIR/.n8gnull.app.staging.XXXXXX")"
cleanup() {
  if [ -e "$APP_STAGE" ]; then
    rm -rf "$APP_STAGE"
  fi
}
trap cleanup EXIT

echo "==> [2/5] Staging bundle in $INSTALL_DIR and verifying signature..."
ditto "$APP_SRC" "$APP_STAGE"
codesign --verify --deep --strict "$APP_STAGE"

if [[ -n "${N8GNULL_APP_INSTALL_DIR:-}" ]]; then
  if [[ -e "$APP_DST" || -L "$APP_DST" ]]; then
    echo "error: refusing to replace $APP_DST" >&2
    exit 1
  fi
  mv "$APP_STAGE" "$APP_DST"
  codesign --verify --deep --strict "$APP_DST"
  echo "Installed $APP_DST"
  exit 0
fi

# ---------------------------------------------------------------------------
# Step 3: Gracefully quit running n8gnull.app (if any)
# ---------------------------------------------------------------------------
is_n8gnull_running() {
  pgrep -f "/Applications/n8gnull\.app/Contents/MacOS/n8gnull" >/dev/null 2>&1
}

if is_n8gnull_running; then
  echo "==> [3/5] Quitting running n8gnull.app gracefully..."
  osascript -e "tell application id \"${APP_BUNDLE_ID}\" to quit" >/dev/null 2>&1 || true
  for _ in $(seq 1 100); do
    sleep 0.1
    if ! is_n8gnull_running; then
      break
    fi
  done
  if is_n8gnull_running; then
    echo "    n8gnull.app did not exit within 10s; sending SIGTERM..."
    pkill -TERM -f "/Applications/n8gnull\.app/Contents/MacOS/n8gnull" >/dev/null 2>&1 || true
    for _ in $(seq 1 50); do
      sleep 0.1
      if ! is_n8gnull_running; then
        break
      fi
    done
  fi
  if is_n8gnull_running; then
    echo "error: n8gnull.app is still running; please quit it manually and retry." >&2
    exit 1
  fi
else
  echo "==> [3/5] n8gnull.app is not running."
fi

# ---------------------------------------------------------------------------
# Step 4: Atomic swap into /Applications/n8gnull.app + LaunchServices refresh
# ---------------------------------------------------------------------------
echo "==> [4/5] Installing $APP_DST (previous backup -> $APP_PREV)..."
mkdir -p "$STATE_DIR"
if [ -d "$APP_DST" ]; then
  rm -rf "$APP_PREV"
  mv "$APP_DST" "$APP_PREV"
fi
mv "$APP_STAGE" "$APP_DST"

codesign --verify --deep --strict "$APP_DST"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP_DST"

# ---------------------------------------------------------------------------
# Step 5: Relaunch (unless --no-launch)
# ---------------------------------------------------------------------------
if [ "$NO_LAUNCH" = "0" ]; then
  echo "==> [5/5] Launching $APP_DST..."
  open -a "$APP_DST"
  for _ in $(seq 1 30); do
    sleep 0.1
    if is_n8gnull_running; then
      echo "==> [n8gnull rebuild] COMPLETE (${GIT_SHA}${DIRTY} running from ${APP_DST})."
      exit 0
    fi
  done
  echo "warning: n8gnull.app launched but process did not appear within 3s." >&2
else
  echo "==> [5/5] Installed $APP_DST (--no-launch)."
fi

echo "==> [n8gnull rebuild] COMPLETE (${GIT_SHA}${DIRTY})."
