import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  backupVerifyDockerRmArgs,
  backupVerifyDockerRunArgs,
} from "./project-backups.ts";

const CONTAINER = "flux-backup-verify-abc123def456";

test("restore-verify cleanup removes the anonymous Postgres volume", () => {
  assert.deepEqual(backupVerifyDockerRmArgs(CONTAINER), [
    "rm",
    "-f",
    "-v",
    CONTAINER,
  ]);
});

test("restore-verify docker run keeps PGDATA off tmpfs", () => {
  const args = backupVerifyDockerRunArgs({
    containerName: CONTAINER,
    password: "verify-secret",
    image: "postgres:17-alpine",
  });
  assert.deepEqual(args, [
    "run",
    "--rm",
    "--name",
    CONTAINER,
    "-d",
    "-e",
    "POSTGRES_PASSWORD=verify-secret",
    "postgres:17-alpine",
  ]);
  assert.equal(args.includes("--tmpfs"), false);
  assert.equal(
    args.some((arg) => arg.includes("/var/lib/postgresql")),
    false,
  );
});

test("verifyBackupRestore uses volume-removing rm on both cleanup paths", () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "project-backups.ts"),
    "utf8",
  );
  const start = source.indexOf("export async function verifyBackupRestore");
  const end = source.indexOf("export async function streamBackupFile");
  assert.ok(start >= 0 && end > start);
  const fn = source.slice(start, end);
  const rmCalls = fn.match(/runDocker\(backupVerifyDockerRmArgs\(/g) ?? [];
  assert.equal(
    rmCalls.length,
    2,
    "pre-cleanup and the finally path must both pass docker rm -v",
  );
  assert.match(fn, /runDocker\(\s*backupVerifyDockerRunArgs\(/);
  assert.equal(fn.includes('["rm", "-f"'), false);
});
