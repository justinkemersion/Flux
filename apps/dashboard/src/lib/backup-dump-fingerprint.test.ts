import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BackupStorage } from "./backup-storage.js";
import { purgeBackupArtifacts } from "./project-backups.js";
import {
  customDumpTimestampSpan,
  fingerprintCustomDumpBytes,
  fingerprintCustomDumpFile,
  fingerprintSidecarPath,
  formatFingerprintSidecar,
  parseFingerprintSidecar,
  writeFingerprintSidecar,
} from "./backup-dump-fingerprint.js";

function writeInt(value: number, size: number): Buffer {
  const buf = Buffer.alloc(size);
  let n = value;
  for (let i = 0; i < size; i++) {
    buf[i] = n & 0xff;
    n >>= 8;
  }
  return buf;
}

/** Independent layout of a PostgreSQL custom archive header plus a payload. */
function customArchive(input: {
  major: number;
  minor: number;
  timestamps: number[];
  tail: Buffer;
}): Buffer {
  const intSize = 4;
  const chunks: Buffer[] = [
    Buffer.from("PGDMP"),
    Buffer.from([input.major, input.minor, 0, intSize]),
  ];
  if (input.major > 1 || input.minor >= 7) chunks.push(Buffer.from([8]));
  chunks.push(Buffer.from([1]));
  if (input.major > 1 || input.minor >= 15) chunks.push(Buffer.from([1]));
  if (input.timestamps.length !== 7) {
    throw new Error("custom archive header stores seven timestamp integers");
  }
  for (const ts of input.timestamps) chunks.push(writeInt(ts, intSize));
  chunks.push(input.tail);
  return Buffer.concat(chunks);
}

test("custom archive 1.16 timestamp span is the seven header integers", () => {
  const archive = customArchive({
    major: 1,
    minor: 16,
    timestamps: [1, 2, 3, 4, 5, 126, 0],
    tail: Buffer.from("TOC-AND-DATA"),
  });
  assert.deepEqual(customDumpTimestampSpan(archive), { start: 12, length: 28 });
});

test("fingerprint ignores pg_dump header timestamps and catches a data change", () => {
  const tail = Buffer.from("schema t_abc_api\nCOPY users\n1\talice\n");
  const morning = customArchive({
    major: 1,
    minor: 16,
    timestamps: [11, 4, 9, 14, 11, 126, 0],
    tail,
  });
  const evening = customArchive({
    major: 1,
    minor: 16,
    timestamps: [58, 41, 18, 14, 11, 126, 1],
    tail,
  });
  assert.equal(fingerprintCustomDumpBytes(morning), fingerprintCustomDumpBytes(evening));

  const changed = Buffer.from(tail);
  changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff;
  const edited = customArchive({
    major: 1,
    minor: 16,
    timestamps: [11, 4, 9, 14, 11, 126, 0],
    tail: changed,
  });
  assert.notEqual(fingerprintCustomDumpBytes(morning), fingerprintCustomDumpBytes(edited));
});

test("fingerprint ignores timestamps on the v1 archive version too", () => {
  const tail = Buffer.from("dedicated-db-bytes");
  const first = customArchive({
    major: 1,
    minor: 15,
    timestamps: [0, 0, 0, 1, 0, 120, 0],
    tail,
  });
  const second = customArchive({
    major: 1,
    minor: 15,
    timestamps: [59, 59, 23, 31, 11, 126, -1],
    tail,
  });
  assert.equal(customDumpTimestampSpan(first).start, 12);
  assert.equal(fingerprintCustomDumpBytes(first), fingerprintCustomDumpBytes(second));
});

test("file fingerprint matches the in-memory fingerprint", async () => {
  const archive = customArchive({
    major: 1,
    minor: 16,
    timestamps: [8, 8, 8, 8, 8, 100, 0],
    tail: Buffer.from("block"),
  });
  const dir = await mkdtemp(path.join(tmpdir(), "flux-fp-"));
  const dumpPath = path.join(dir, "backup.dump");
  await writeFile(dumpPath, archive);
  assert.equal(await fingerprintCustomDumpFile(dumpPath), fingerprintCustomDumpBytes(archive));
  const sidecar = formatFingerprintSidecar(fingerprintCustomDumpBytes(archive));
  assert.equal(parseFingerprintSidecar(sidecar), fingerprintCustomDumpBytes(archive));
  assert.equal(parseFingerprintSidecar(`flux-pgdump-custom-v0 ${"ab".repeat(32)}\n`), null);
  await rm(dir, { recursive: true, force: true });
});

test("purge removes the fingerprint sidecar with the dump", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "flux-fp-purge-"));
  const projectId = "11111111-1111-4111-8111-111111111111";
  const backupId = "22222222-2222-4222-8222-222222222222";
  const storage: BackupStorage = {
    ensureRoots: async () => undefined,
    absoluteLocalRoot: () => dir,
    localPathForBackup: (pid, id) => path.join(dir, pid, `${id}.dump`),
    uploadOffsite: async () => {
      throw new Error("uploadOffsite not used");
    },
    deleteOffsite: async () => undefined,
    usesR2Offsite: () => false,
  };
  const dumpPath = storage.localPathForBackup(projectId, backupId);
  await mkdir(path.dirname(dumpPath), { recursive: true });
  const archive = customArchive({
    major: 1,
    minor: 16,
    timestamps: [1, 1, 1, 1, 1, 1, 0],
    tail: Buffer.from("x"),
  });
  await writeFile(dumpPath, archive);
  await writeFingerprintSidecar(dumpPath, fingerprintCustomDumpBytes(archive));
  await purgeBackupArtifacts({ id: backupId, projectId, offsiteKey: null }, storage);
  await assert.rejects(() => access(dumpPath, constants.F_OK), { code: "ENOENT" });
  await assert.rejects(() => access(fingerprintSidecarPath(dumpPath), constants.F_OK), {
    code: "ENOENT",
  });
  await rm(dir, { recursive: true, force: true });
});
