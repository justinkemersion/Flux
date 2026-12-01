import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FLUX_CLI_MIN_BYTES,
  FLUX_CLI_SHA256_HEADER,
  buildFluxInstallScript,
  publicCliBundleUrl,
  resolveCliBundlePath,
  sha256File,
} from "./cli-install-artifact.ts";

const SCRIPT = buildFluxInstallScript();

function sha256(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

function paddedCli(firstLine: string, extra = ""): Buffer {
  const head = `${firstLine}\n${extra}\n`;
  if (Buffer.byteLength(head) >= FLUX_CLI_MIN_BYTES) return Buffer.from(head);
  return Buffer.concat([
    Buffer.from(head),
    Buffer.alloc(FLUX_CLI_MIN_BYTES - Buffer.byteLength(head), 0x20),
  ]);
}

function listen(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr == null || typeof addr === "string") {
        reject(new Error("expected a TCP port"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function runBash(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", [], { env: { NODE_ENV: "test", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(script);
  });
}

test("install script is valid bash and keeps the public download URL", async () => {
  assert.match(SCRIPT, /^#!\/usr\/bin\/env bash\nset -euo pipefail\n/u);
  assert.match(SCRIPT, new RegExp(publicCliBundleUrl().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
  assert.match(SCRIPT, /X-Flux-Cli-Sha256/u);
  assert.match(SCRIPT, /#!\/usr\/bin\/env node/u);
  assert.equal(SCRIPT.includes("FLUX_API_TOKEN"), false);
  const dir = mkdtempSync(join(tmpdir(), "flux-install-syntax-"));
  const file = join(dir, "install.sh");
  writeFileSync(file, SCRIPT);
  const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
    const child = spawn("bash", ["-n", file]);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
});

test("resolveCliBundlePath prefers an existing FLUX_CLI_BUNDLE_PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "flux-cli-path-"));
  const file = join(dir, "index.cjs");
  writeFileSync(file, "#!/usr/bin/env node\n");
  assert.equal(resolveCliBundlePath({ FLUX_CLI_BUNDLE_PATH: file }, ["/missing"]), file);
  assert.equal(
    resolveCliBundlePath({ FLUX_CLI_BUNDLE_PATH: join(dir, "nope") }, ["/missing"]),
    null,
  );
});

test("sha256File matches the bytes on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flux-cli-hash-"));
  const file = join(dir, "index.cjs");
  const body = paddedCli("#!/usr/bin/env node");
  writeFileSync(file, body);
  assert.equal(await sha256File(file), sha256(body));
});

test("installer writes a verified CLI and can be re-run", async () => {
  const body = paddedCli("#!/usr/bin/env node", "console.log('flux-test');");
  const digest = sha256(body);
  const served = await listen((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/javascript",
      "Content-Length": String(body.length),
      "X-Flux-Cli-Sha256": digest,
    });
    res.end(body);
  });
  const home = mkdtempSync(join(tmpdir(), "flux-install-home-"));
  try {
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      FLUX_INSTALL_CLI_URL: `http://127.0.0.1:${served.port}/api/install/cli`,
    };
    const first = await runBash(SCRIPT, env);
    assert.equal(first.code, 0, first.stderr);
    const installed = join(home, ".local", "bin", "flux");
    assert.equal(readFileSync(installed).equals(body), true);
    assert.equal(readFileSync(installed, "utf8").startsWith("#!/usr/bin/env node\n"), true);
    const second = await runBash(SCRIPT, env);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(readFileSync(installed).equals(body), true);
  } finally {
    await close(served.server);
  }
});

test("installer accepts a lowercase checksum header", async () => {
  const body = paddedCli("#!/usr/bin/env node");
  const digest = sha256(body).toUpperCase();
  const served = await listen((_req, res) => {
    res.writeHead(200, {
      "content-type": "application/javascript",
      "x-flux-cli-sha256": digest,
    });
    res.end(body);
  });
  const home = mkdtempSync(join(tmpdir(), "flux-install-case-"));
  try {
    const result = await runBash(SCRIPT, {
      PATH: process.env.PATH ?? "",
      HOME: home,
      FLUX_INSTALL_CLI_URL: `http://127.0.0.1:${served.port}/api/install/cli`,
    });
    assert.equal(result.code, 0, result.stderr);
  } finally {
    await close(served.server);
  }
});

test("installer refuses a checksum mismatch and keeps the previous binary", async () => {
  const body = paddedCli("#!/usr/bin/env node", "new");
  const served = await listen((_req, res) => {
    res.writeHead(200, {
      [FLUX_CLI_SHA256_HEADER]: "a".repeat(64),
    });
    res.end(body);
  });
  const home = mkdtempSync(join(tmpdir(), "flux-install-mismatch-"));
  const binDir = join(home, ".local", "bin");
  const installed = join(binDir, "flux");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(installed, "OLD");
  try {
    const result = await runBash(SCRIPT, {
      PATH: process.env.PATH ?? "",
      HOME: home,
      FLUX_INSTALL_CLI_URL: `http://127.0.0.1:${served.port}/api/install/cli`,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /checksum mismatch/u);
    assert.equal(readFileSync(installed, "utf8"), "OLD");
  } finally {
    await close(served.server);
  }
});

test("installer refuses a non-200 download", async () => {
  const served = await listen((_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end('{"error":"no"}');
  });
  const home = mkdtempSync(join(tmpdir(), "flux-install-503-"));
  try {
    const result = await runBash(SCRIPT, {
      PATH: process.env.PATH ?? "",
      HOME: home,
      FLUX_INSTALL_CLI_URL: `http://127.0.0.1:${served.port}/api/install/cli`,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /error: failed to download/u);
    assert.equal(existsSync(join(home, ".local", "bin", "flux")), false);
  } finally {
    await close(served.server);
  }
});

test("installer refuses a file without the node shebang", async () => {
  const body = paddedCli("not a cli");
  const served = await listen((_req, res) => {
    res.writeHead(200, { [FLUX_CLI_SHA256_HEADER]: sha256(body) });
    res.end(body);
  });
  const home = mkdtempSync(join(tmpdir(), "flux-install-shebang-"));
  try {
    const result = await runBash(SCRIPT, {
      PATH: process.env.PATH ?? "",
      HOME: home,
      FLUX_INSTALL_CLI_URL: `http://127.0.0.1:${served.port}/api/install/cli`,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /not the flux Node CLI/u);
  } finally {
    await close(served.server);
  }
});

test("installer refuses an undersized download", async () => {
  const body = Buffer.from("#!/usr/bin/env node\nconsole.log(1)\n");
  const served = await listen((_req, res) => {
    res.writeHead(200, { [FLUX_CLI_SHA256_HEADER]: sha256(body) });
    res.end(body);
  });
  const home = mkdtempSync(join(tmpdir(), "flux-install-small-"));
  try {
    const result = await runBash(SCRIPT, {
      PATH: process.env.PATH ?? "",
      HOME: home,
      FLUX_INSTALL_CLI_URL: `http://127.0.0.1:${served.port}/api/install/cli`,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /byte minimum/u);
  } finally {
    await close(served.server);
  }
});

test("installer refuses Node.js older than 20", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flux-install-node18-"));
  const fake = join(dir, "node");
  writeFileSync(
    fake,
    "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo v18.20.0; exit 0; fi\nif [ \"$1\" = \"-p\" ]; then echo 18; exit 0; fi\nexit 1\n",
  );
  chmodSync(fake, 0o755);
  const home = mkdtempSync(join(tmpdir(), "flux-install-node18-home-"));
  const result = await runBash(SCRIPT, {
    PATH: `${dir}:${process.env.PATH ?? ""}`,
    HOME: home,
    FLUX_INSTALL_CLI_URL: "http://127.0.0.1:9/api/install/cli",
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Node\.js 20 or newer is required \(found v18\.20\.0\)/u);
});

test("GET /api/install/cli returns the file bytes and matching checksum header", async () => {
  const body = paddedCli("#!/usr/bin/env node", "route");
  const dir = mkdtempSync(join(tmpdir(), "flux-install-route-"));
  const file = join(dir, "index.cjs");
  writeFileSync(file, body);
  const previous = process.env.FLUX_CLI_BUNDLE_PATH;
  process.env.FLUX_CLI_BUNDLE_PATH = file;
  try {
    const { GET } = await import("../../app/api/install/cli/route.ts");
    const response = await GET();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-flux-cli-sha256"), sha256(body));
    assert.equal(response.headers.get("content-length"), String(body.length));
    const received = Buffer.from(await response.arrayBuffer());
    assert.equal(sha256(received), sha256(body));
    assert.equal(received.subarray(0, 19).toString("utf8"), "#!/usr/bin/env node");
  } finally {
    if (previous === undefined) delete process.env.FLUX_CLI_BUNDLE_PATH;
    else process.env.FLUX_CLI_BUNDLE_PATH = previous;
  }
});

test("installer refuses a missing node binary", async () => {
  const home = mkdtempSync(join(tmpdir(), "flux-install-nonode-"));
  const result = await runBash(SCRIPT, {
    PATH: "/usr/bin:/bin",
    HOME: home,
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /node' was not found on PATH/u);
});
