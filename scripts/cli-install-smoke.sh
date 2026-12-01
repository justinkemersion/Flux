#!/usr/bin/env bash
# Build is the caller's job (`pnpm --filter @flux/cli build`), the same command
# the dashboard image runs. This script serves that artifact through the real
# route handlers and installs it where the repo is not on the module path.
#
# Default mode is a container with only Node (curl is installed there when the
# base image does not already have it — the installer requires curl).
# FLUX_INSTALL_SMOKE_MODE=local runs the same guest script on this machine with
# a clean HOME. Use that to reproduce a failure when docker is unavailable.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BUNDLE="${FLUX_CLI_BUNDLE_PATH:-$ROOT/packages/cli/dist/index.cjs}"
if [[ ! -f "$BUNDLE" ]]; then
  echo "error: CLI bundle not found at ${BUNDLE}." >&2
  echo "Build it with: pnpm --filter @flux/cli build" >&2
  exit 1
fi
export FLUX_CLI_BUNDLE_PATH="$BUNDLE"

MODE="${FLUX_INSTALL_SMOKE_MODE:-docker}"
PORT_FILE="$(mktemp)"
pnpm exec tsx "$ROOT/scripts/serve-cli-install.ts" >"$PORT_FILE" &
SERVER_PID=$!
cleanup() {
  if kill -0 "$SERVER_PID" >/dev/null 2>&1; then
    kill "$SERVER_PID" >/dev/null 2>&1 || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$PORT_FILE"
}
trap cleanup EXIT

PORT=""
for _ in $(seq 1 100); do
  PORT="$(grep '^PORT=' "$PORT_FILE" | tail -n 1 | cut -d= -f2 || true)"
  if [[ -n "$PORT" ]]; then
    break
  fi
  if ! kill -0 "$SERVER_PID" >/dev/null 2>&1; then
    echo "error: install server exited before listening" >&2
    cat "$PORT_FILE" >&2
    exit 1
  fi
  sleep 0.1
done
if [[ -z "$PORT" ]]; then
  echo "error: install server did not report a port" >&2
  cat "$PORT_FILE" >&2
  exit 1
fi

export INSTALL_URL="http://127.0.0.1:${PORT}/install"
export FLUX_INSTALL_CLI_URL="http://127.0.0.1:${PORT}/api/install/cli"
export FLUX_DASHBOARD_BASE="http://127.0.0.1:${PORT}"
export EXPECT_VERSION
EXPECT_VERSION="$(node -p 'JSON.parse(require("node:fs").readFileSync("packages/cli/package.json","utf8")).version')"
export EXPECT_SHA="${FLUX_EXPECT_SHA:-$(git rev-parse HEAD)}"

echo "install smoke: mode=${MODE} port=${PORT} version=${EXPECT_VERSION} sha=${EXPECT_SHA}"

if [[ "$MODE" == "local" ]]; then
  clean_home="$(mktemp -d)"
  env -i \
    HOME="$clean_home" \
    PATH="${PATH}" \
    INSTALL_URL="$INSTALL_URL" \
    FLUX_INSTALL_CLI_URL="$FLUX_INSTALL_CLI_URL" \
    FLUX_DASHBOARD_BASE="$FLUX_DASHBOARD_BASE" \
    EXPECT_VERSION="$EXPECT_VERSION" \
    EXPECT_SHA="$EXPECT_SHA" \
    bash "$ROOT/scripts/cli-install-smoke-guest.sh"
  exit 0
fi

if [[ "$MODE" != "docker" ]]; then
  echo "error: FLUX_INSTALL_SMOKE_MODE must be docker or local (got ${MODE})." >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "error: docker is required for the clean-container install smoke." >&2
  exit 1
fi

IMAGE="${FLUX_INSTALL_SMOKE_IMAGE:-node:22-bookworm}"
docker run --rm --network host -i \
  -e INSTALL_URL \
  -e FLUX_INSTALL_CLI_URL \
  -e FLUX_DASHBOARD_BASE \
  -e EXPECT_VERSION \
  -e EXPECT_SHA \
  -e FLUX_INSTALL_SMOKE_ISOLATED=1 \
  "$IMAGE" \
  bash -eu -c 'if ! command -v curl >/dev/null 2>&1; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates >/dev/null; fi; bash -s' \
  < "$ROOT/scripts/cli-install-smoke-guest.sh"
