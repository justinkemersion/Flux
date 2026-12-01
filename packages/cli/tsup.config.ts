import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

const packageDir = dirname(fileURLToPath(import.meta.url));
const ssh2Stub = resolve(packageDir, "scripts/ssh2-optional-stub.cjs");

/**
 * `ssh2` is a native addon that docker-modem imports unconditionally. Bundle a stub
 * so the published CLI starts without it. Real SSH transports are refused at connect.
 */
function optionalSsh2Plugin() {
  return {
    name: "flux-optional-ssh2",
    setup(build: {
      onResolve: (
        options: { filter: RegExp },
        callback: () => { path: string },
      ) => void;
    }) {
      build.onResolve({ filter: /^ssh2$/ }, () => ({ path: ssh2Stub }));
    },
  };
}

function git(args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", packageDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
  } catch {
    return null;
  }
}

function envOrNull(name: string): string | null {
  const raw = process.env[name];
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

/**
 * Provenance embedded in the bundle so the runnable artifact can be checked against the
 * source it was produced from. Deterministic inputs (commit, repo root, package version)
 * come from git and package.json at build time; nothing is inferred from mtime at runtime.
 * Dirtiness ignores untracked files, matching `readSourceCheckoutState`.
 *
 * Container builds fall back to `FLUX_BUILD_*`: the dashboard image build context excludes
 * `.git`, so git is unavailable there and the caller supplies the commit as a build arg.
 * `buildRepoRoot` stays null in that case, which is correct — the resulting bundle is a
 * distributable release with no local checkout to compare against.
 */
function buildProvenanceJson(): string {
  const pkg = JSON.parse(
    readFileSync(`${packageDir}/package.json`, "utf8"),
  ) as { version?: unknown };
  const gitSha = git(["rev-parse", "HEAD"]);
  const gitStatus = gitSha == null
    ? null
    : git(["status", "--porcelain", "--untracked-files=no"]);
  const envDirty = envOrNull("FLUX_BUILD_DIRTY");
  return JSON.stringify({
    version: typeof pkg.version === "string" ? pkg.version : null,
    sourceSha: gitSha ?? envOrNull("FLUX_BUILD_SOURCE_SHA"),
    sourceDirtyAtBuild:
      gitStatus != null
        ? gitStatus !== ""
        : envDirty == null
          ? null
          : envDirty === "1" || envDirty === "true",
    buildTimestamp:
      envOrNull("FLUX_BUILD_TIMESTAMP") ?? new Date().toISOString(),
    buildRepoRoot: git(["rev-parse", "--show-toplevel"]),
  });
}

export default defineConfig({
  define: {
    __FLUX_BUILD_PROVENANCE__: JSON.stringify(buildProvenanceJson()),
  },
  entry: ["src/index.ts"],
  outDir: "dist",
  // CJS so bundled Commander (CJS + require(node builtins)) works; ESM output hits esbuild’s
  // unsupported dynamic `require("events")` inside wrapped CJS. Package remains `"type":"module"`
  // for `src/`; the published runnable artifact is `dist/index.cjs`.
  format: ["cjs"],
  platform: "node",
  target: "node20",
  clean: true,
  sourcemap: true,
  dts: {
    compilerOptions: {
      // DTS worker injects deprecated `baseUrl`; TS 6 wants this here, not only in tsconfig, to avoid TS5101.
      ignoreDeprecations: "6.0",
    },
  },
  treeshake: true,
  bundle: true,
  // Shebang comes from src/index.ts; avoid duplicating tsup banner (breaks tsup parse).
  outExtension: () => ({ js: ".cjs" }),
  // One file for `GET /api/install/cli`. tsup externalizes production dependencies
  // unless `noExternal` matches, which is why a short allowlist left new
  // `@flux/core/*` subpaths as runtime `require`s. Bundle every JavaScript
  // dependency. `ssh2` is rewritten to scripts/ssh2-optional-stub.cjs because
  // docker-modem imports that native addon at load time.
  noExternal: [/.*/],
  external: [],
  esbuildPlugins: [optionalSsh2Plugin()],
  esbuildOptions: (o) => {
    o.legalComments = "none";
  },
});
