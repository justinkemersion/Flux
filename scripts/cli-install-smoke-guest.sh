#!/usr/bin/env bash
# Runs inside a clean environment: Node and curl, no Flux checkout, no node_modules.
# The host passes INSTALL_URL, FLUX_INSTALL_CLI_URL, FLUX_DASHBOARD_BASE,
# EXPECT_VERSION, and EXPECT_SHA.
set -euo pipefail

: "${INSTALL_URL:?INSTALL_URL is required}"
: "${FLUX_INSTALL_CLI_URL:?FLUX_INSTALL_CLI_URL is required}"
: "${FLUX_DASHBOARD_BASE:?FLUX_DASHBOARD_BASE is required}"
: "${EXPECT_VERSION:?EXPECT_VERSION is required}"
: "${EXPECT_SHA:?EXPECT_SHA is required}"

export HOME="${HOME:-/tmp/flux-install-smoke}"
mkdir -p "$HOME"
cd "$HOME"

curl -fsSL "$INSTALL_URL" | bash
export PATH="$HOME/.local/bin:$PATH"

test -x "$HOME/.local/bin/flux"
test ! -d "$HOME/node_modules"
# Set by the docker invocation. A local run shares the host filesystem, so this
# check only applies inside the container.
if [[ "${FLUX_INSTALL_SMOKE_ISOLATED:-}" == "1" ]]; then
  test ! -d /workspace/node_modules
  test ! -e /workspace/packages/cli/dist/index.cjs
fi

help_out="$(flux --help)"
ver_out="$(flux --version)"
push_help="$(flux push --help)"
json_out="$(flux version --json)"

printf '%s\n' "$help_out"
printf '%s\n' "$ver_out"
printf '%s\n' "$push_help"

printf '%s\n' "$help_out" | grep -q "Usage: flux"
printf '%s\n' "$help_out" | grep -q "push"
first="$(printf '%s\n' "$ver_out" | head -n 1)"
second="$(printf '%s\n' "$ver_out" | sed -n '2p')"
test "$first" = "$EXPECT_VERSION"
test "$second" = "commit $EXPECT_SHA"
printf '%s\n' "$push_help" | grep -q -- "--dry-run"
printf '%s\n' "$json_out" | grep -q "\"version\": \"$EXPECT_VERSION\""
printf '%s\n' "$json_out" | grep -q "\"sourceSha\": \"$EXPECT_SHA\""
printf '%s\n' "$json_out" | grep -q '"runtime": "bundle"'
