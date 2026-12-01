import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Public control-plane origin. The installer script defaults to this host. */
export const FLUX_PUBLIC_ORIGIN = "https://flux.vsl-base.com";

export const FLUX_CLI_BUNDLE_URL_PATH = "/api/install/cli";

/** Response header: lowercase hex SHA-256 of the CLI body. */
export const FLUX_CLI_SHA256_HEADER = "X-Flux-Cli-Sha256";

/**
 * Installer rejects downloads smaller than this. The real bundle is megabytes;
 * the floor catches error pages and truncated bodies that still start with a shebang.
 */
export const FLUX_CLI_MIN_BYTES = 65_536;

export function publicCliBundleUrl(): string {
  return `${FLUX_PUBLIC_ORIGIN}${FLUX_CLI_BUNDLE_URL_PATH}`;
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const input = createReadStream(filePath);
    input.on("error", reject);
    input.on("data", (chunk) => {
      hash.update(chunk);
    });
    input.on("end", () => {
      resolve(hash.digest("hex"));
    });
  });
}

/**
 * Where `/api/install/cli` reads the artifact.
 *
 * Production copies `packages/cli/dist/index.cjs` to `/app/packages/cli/dist`.
 * `FLUX_CLI_BUNDLE_PATH` overrides that for tests. The repo-relative candidate
 * covers `next dev` and CI checkouts that are not mounted at `/workspace`.
 */
export function defaultCliBundleCandidates(): readonly string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const fromDashboardLib = join(
    here,
    "..",
    "..",
    "..",
    "..",
    "packages",
    "cli",
    "dist",
    "index.cjs",
  );
  return [
    join("/app", "packages", "cli", "dist", "index.cjs"),
    join("/workspace", "packages", "cli", "dist", "index.cjs"),
    fromDashboardLib,
  ];
}

export function resolveCliBundlePath(
  env: NodeJS.ProcessEnv | { FLUX_CLI_BUNDLE_PATH?: string | undefined } = process.env,
  candidates: readonly string[] = defaultCliBundleCandidates(),
): string | null {
  const envPath = env.FLUX_CLI_BUNDLE_PATH?.trim();
  if (envPath && existsSync(envPath)) return envPath;
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Bash installer served at `GET /install`.
 *
 * The default download URL stays `https://flux.vsl-base.com/api/install/cli`.
 * `FLUX_INSTALL_CLI_URL` overrides it for the smoke test and for an operator
 * pointing the same script at another dashboard. The script does not infer the
 * host it was curled from.
 */
export function buildFluxInstallScript(): string {
  const cliUrl = publicCliBundleUrl();
  const minBytes = String(FLUX_CLI_MIN_BYTES);
  const lines = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "# Flux CLI installer. Requires Node.js 20+ and curl.",
    "# Writes one self-contained JavaScript file. Does not install npm packages.",
    "EM='\\033[38;2;52;211;153m'",
    "AM='\\033[38;2;245;158;11m'",
    "ZN='\\033[38;2;161;161;170m'",
    "ZK='\\033[38;2;82;82;91m'",
    "DI='\\033[2m'",
    "RS='\\033[0m'",
    "",
    'echo -e "${DI}--- Flux Synchronization ---${RS}"',
    'echo -e "${ZK}# environment audit${RS}"',
    "",
    'if ! command -v node >/dev/null 2>&1; then',
    '  echo "error: Node.js 20 or newer is required to install flux. \'node\' was not found on PATH." >&2',
    "  exit 1",
    "fi",
    "",
    'node_ver="$(node -v 2>/dev/null || true)"',
    "node_major=\"$(node -p 'process.versions.node.split(\".\")[0]' 2>/dev/null || true)\"",
    'case "$node_major" in',
    "  ''|*[!0-9]*)",
    '    echo "error: could not read the Node.js major version (node -v: ${node_ver:-unknown}). Node.js 20 or newer is required." >&2',
    "    exit 1",
    "    ;;",
    "esac",
    'if [ "$node_major" -lt 20 ]; then',
    '  echo "error: Node.js 20 or newer is required (found ${node_ver})." >&2',
    "  exit 1",
    "fi",
    'echo -e "  ${EM}Node.js ${node_ver} detected.${RS}"',
    "",
    'if ! command -v curl >/dev/null 2>&1; then',
    '  echo "error: curl is required to download the flux CLI." >&2',
    "  exit 1",
    "fi",
    "",
    'if [ "${1:-}" = "" ] && [ "${HOME:-}" = "" ]; then',
    '  echo "error: HOME is not set. Pass an install directory: bash -s /path/to/bin" >&2',
    "  exit 1",
    "fi",
    'INSTALL_DIR="${1:-$HOME/.local/bin}"',
    'BIN="${INSTALL_DIR}/flux"',
    "",
    'case ":${PATH:-}:" in',
    '  *":${INSTALL_DIR}:"*)',
    '    echo -e "  ${ZN}PATH Status${RS}  ${EM}PRESENT${RS}  ${DI}(${INSTALL_DIR})${RS}"',
    "    ;;",
    "  *)",
    '    echo -e "  ${ZN}PATH Status${RS}  ${AM}ABSENT${RS}  ${DI}(${INSTALL_DIR} not on PATH)${RS}"',
    "    ;;",
    "esac",
    "",
    `CLI_URL="\${FLUX_INSTALL_CLI_URL:-${cliUrl}}"`,
    'case "$CLI_URL" in',
    "  http://*|https://*) ;;",
    "  *)",
    '    echo "error: FLUX_INSTALL_CLI_URL must be an http:// or https:// URL." >&2',
    "    exit 1",
    "    ;;",
    "esac",
    "if printf '%s\\n' \"$CLI_URL\" | grep -q '[^][A-Za-z0-9:/?&=%._~#@+-]'; then",
    '  echo "error: FLUX_INSTALL_CLI_URL contains a character the installer will not pass to curl." >&2',
    "  exit 1",
    "fi",
    "",
    'WORKDIR="$(mktemp -d)"',
    'BODY="${WORKDIR}/flux"',
    'HDR="${WORKDIR}/headers"',
    'STAGE=""',
    "cleanup() {",
    '  rm -rf "$WORKDIR"',
    '  if [ -n "${STAGE}" ] && [ -f "${STAGE}" ]; then',
    '    rm -f "${STAGE}"',
    "  fi",
    "}",
    "trap cleanup EXIT",
    "",
    "echo",
    'echo -e "${ZK}# install${RS}"',
    "",
    'if ! curl -fsSL --retry 3 --retry-delay 1 -D "$HDR" -o "$BODY" -- "$CLI_URL"; then',
    '  echo "error: failed to download the flux CLI from ${CLI_URL} (HTTP status was not 200, the connection failed, or the transfer was truncated)." >&2',
    "  exit 1",
    "fi",
    "",
    "size=\"$(wc -c < \"$BODY\" | tr -d '[:space:]')\"",
    `if [ "$size" -lt ${minBytes} ]; then`,
    `  echo "error: downloaded flux CLI is \${size} bytes, under the ${minBytes} byte minimum. Refusing a truncated or unexpected file." >&2`,
    "  exit 1",
    "fi",
    "",
    "content_length=\"$(awk '{ line=$0; gsub(/\\r/, \"\", line); low=tolower(line); if (low ~ /^http\\//) len=\"\"; if (low ~ /^content-length:/) { sub(/^[^:]*:[ \\t]*/, \"\", line); len=line } } END { print len }' \"$HDR\")\"",
    'if [ -n "$content_length" ] && [ "$size" != "$content_length" ]; then',
    '  echo "error: download size ${size} does not match Content-Length ${content_length}." >&2',
    "  exit 1",
    "fi",
    "",
    "shebang=\"$(head -n 1 \"$BODY\" | tr -d '\\r')\"",
    'if [ "$shebang" != "#!/usr/bin/env node" ]; then',
    '  echo "error: downloaded file is not the flux Node CLI (first line: ${shebang})." >&2',
    "  exit 1",
    "fi",
    "",
    "expected=\"$(awk '{ line=$0; gsub(/\\r/, \"\", line); low=tolower(line); if (low ~ /^http\\//) sum=\"\"; if (low ~ /^x-flux-cli-sha256:/) { sub(/^[^:]*:[ \\t]*/, \"\", line); sum=line } } END { print sum }' \"$HDR\")\"",
    "expected=\"$(printf '%s' \"$expected\" | tr '[:upper:]' '[:lower:]')\"",
    'if [ -z "$expected" ]; then',
    '  echo "error: server did not send an X-Flux-Cli-Sha256 header. Refusing to install an unverified file." >&2',
    "  exit 1",
    "fi",
    'case "$expected" in',
    "  *[!0-9a-f]*)",
    '    echo "error: X-Flux-Cli-Sha256 is not a hex digest." >&2',
    "    exit 1",
    "    ;;",
    "esac",
    "",
    "actual=\"$(node -e 'const fs=require(\"node:fs\"); const c=require(\"node:crypto\"); process.stdout.write(c.createHash(\"sha256\").update(fs.readFileSync(process.argv[1])).digest(\"hex\"))' \"$BODY\")\"",
    'if [ "$actual" != "$expected" ]; then',
    '  echo "error: checksum mismatch (download ${actual}, header ${expected}). The file was not installed." >&2',
    "  exit 1",
    "fi",
    "",
    'mkdir -p "$INSTALL_DIR"',
    'STAGE="${INSTALL_DIR}/.flux-install.$$"',
    'cp "$BODY" "$STAGE"',
    'chmod 755 "$STAGE"',
    'mv -f "$STAGE" "$BIN"',
    'STAGE=""',
    "",
    'echo -e "${EM}  ✓${RS}  CLI written and verified"',
    "echo",
    'echo -e "${ZK}┌ success report${RS}"',
    'printf "  ${ZN}%-14s${RS}  ${EM}%s${RS}\\n" "Binary" "$BIN"',
    'printf "  ${ZN}%-14s${RS}  ${DI}%s${RS}\\n" "Checksum" "$actual"',
    `printf "  \${ZN}%-14s\${RS}  \${DI}%s\${RS}\\n" "Context" "${FLUX_PUBLIC_ORIGIN}"`,
    'printf "  ${ZN}%-14s${RS}  ${EM}%s${RS}\\n" "Status" "Synchronized"',
    'echo -e "${ZK}└${RS}"',
    "echo",
    'if [[ ":${PATH:-}:" != *":${INSTALL_DIR}:"* ]]; then',
    '  echo -e "${AM}!${RS} ${DI}Add:${RS}"',
    '  echo -e "     ${DI}export PATH=\\"$INSTALL_DIR:\\$PATH\\"${RS}"',
    "fi",
    'echo -e "${ZK}# first flight${RS}"',
    'echo -e "  ${ZN}flux login${RS}"',
    'echo -e "  ${ZN}flux create <project>${RS}"',
    'echo -e "  ${ZN}flux --help${RS}"',
    "echo",
    `echo -e "\${DI}docs: ${FLUX_PUBLIC_ORIGIN}/docs\${RS}"`,
    "",
  ];
  return lines.join("\n");
}
