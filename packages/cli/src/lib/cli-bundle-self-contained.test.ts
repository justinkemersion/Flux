import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The served CLI is `packages/cli/dist/index.cjs`. CI builds it before `pnpm test`.
 * Running that file from inside this repo hides the install bug: Node walks up from
 * the script and finds the workspace `node_modules`. These checks copy the artifact
 * outside the repo and also reject leftover `require("@flux/...")` calls.
 */
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const bundlePath = resolve(packageDir, "dist/index.cjs");
const pkg = JSON.parse(readFileSync(resolve(packageDir, "package.json"), "utf8")) as {
  version: string;
};

function assertBundlePresent(): string {
  assert.equal(
    existsSync(bundlePath),
    true,
    "packages/cli/dist/index.cjs is missing. Run: pnpm --filter @flux/cli build",
  );
  return readFileSync(bundlePath, "utf8");
}

test("built CLI bundle does not require workspace packages", () => {
  const source = assertBundlePresent();
  assert.match(source, /^#!\/usr\/bin\/env node\n/u);
  const workspaceRequires = [
    ...source.matchAll(/require\(\s*["'](@flux\/[^"']+)["']\s*\)/gu),
  ].map((match) => match[1]);
  assert.deepEqual(
    workspaceRequires,
    [],
    `bundle still requires workspace packages: ${workspaceRequires.join(", ")}`,
  );
  assert.equal(
    /import\(\s*["']@flux\//u.test(source),
    false,
    "bundle still dynamically imports a workspace package",
  );
  assert.equal(
    /require\(\s*["']ssh2["']\s*\)/u.test(source),
    false,
    "bundle still requires native ssh2 at runtime",
  );
  assert.match(source, /FLUX_SSH2_UNAVAILABLE/u);
});

test("built CLI runs --help and --version outside the monorepo", () => {
  assertBundlePresent();
  const dir = mkdtempSync(join(tmpdir(), "flux-cli-bundle-"));
  const home = mkdtempSync(join(tmpdir(), "flux-cli-home-"));
  const bin = join(dir, "flux");
  copyFileSync(bundlePath, bin);
  chmodSync(bin, 0o755);

  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    // Closed port: version's update probe must not reach production.
    FLUX_DASHBOARD_BASE: "http://127.0.0.1:9",
  };

  const help = execFileSync(process.execPath, [bin, "--help"], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  assert.match(help, /Usage: flux/u);
  assert.match(help, /\bpush\b/u);

  const version = execFileSync(process.execPath, [bin, "--version"], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  const lines = version.trim().split("\n");
  assert.equal(lines[0], pkg.version);
  assert.match(lines[1] ?? "", /^commit [0-9a-f]{40}$/u);

  const jsonRaw = execFileSync(process.execPath, [bin, "version", "--json"], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  const info = JSON.parse(jsonRaw) as { version?: string; sourceSha?: string; runtime?: string };
  assert.equal(info.runtime, "bundle");
  assert.equal(info.version, pkg.version);
  assert.equal(`commit ${info.sourceSha ?? ""}`, lines[1]);

  const pushHelp = execFileSync(process.execPath, [bin, "push", "--help"], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  assert.match(pushHelp, /--dry-run/u);
});
