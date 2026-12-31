import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BackupStorage } from "./backup-storage.js";
import { purgeBackupArtifacts } from "./project-backups.js";
import {
  BACKUP_FINGERPRINT_SIDECAR_VERSION,
  DumpFingerprintError,
  fingerprintCustomDumpBytes,
  fingerprintCustomDumpFile,
  fingerprintSidecarPath,
  formatFingerprintSidecar,
  parseFingerprintSidecar,
  writeFingerprintSidecar,
} from "./backup-dump-fingerprint.js";

const fixtures = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "backup-dump-fingerprint.fixtures",
);

function writeInt(value: number, intSize = 4): Buffer {
  const negative = value < 0;
  let n = negative ? -value : value;
  const buf = Buffer.alloc(1 + intSize);
  buf[0] = negative ? 1 : 0;
  for (let i = 0; i < intSize; i++) {
    buf[1 + i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  return buf;
}

function writeStr(value: string | null): Buffer {
  if (value === null) return writeInt(-1);
  const raw = Buffer.from(value, "utf8");
  return Buffer.concat([writeInt(raw.length), raw]);
}

interface BuiltEntry {
  dumpId: number;
  hadDumper: number;
  tableoid: string;
  oid: string;
  tag: string;
  desc: string;
  section: number;
  defn: string;
  dropStmt: string | null;
  copyStmt: string | null;
  namespace: string | null;
  tablespace: string | null;
  tableam: string | null;
  /** Written only for archive 1.16. */
  relkind: number;
  owner: string;
  withOids: string;
  deps: string[];
  offsetFlag: number;
  offset: number;
}

function buildArchive(input: {
  minor: 15 | 16;
  timestamps: number[];
  entries: BuiltEntry[];
  blocks: Buffer;
}): Buffer {
  if (input.timestamps.length !== 7) {
    throw new Error("custom archive header stores seven timestamp integers");
  }
  const chunks: Buffer[] = [
    Buffer.from("PGDMP"),
    Buffer.from([1, input.minor, 0, 4, 8, 1, 1]),
  ];
  for (const ts of input.timestamps) chunks.push(writeInt(ts));
  chunks.push(writeStr("flux"));
  chunks.push(writeStr("17.2"));
  chunks.push(writeStr("17.2"));
  chunks.push(writeInt(input.entries.length));
  for (const entry of input.entries) {
    chunks.push(writeInt(entry.dumpId));
    chunks.push(writeInt(entry.hadDumper));
    chunks.push(writeStr(entry.tableoid));
    chunks.push(writeStr(entry.oid));
    chunks.push(writeStr(entry.tag));
    chunks.push(writeStr(entry.desc));
    chunks.push(writeInt(entry.section));
    chunks.push(writeStr(entry.defn));
    chunks.push(writeStr(entry.dropStmt));
    chunks.push(writeStr(entry.copyStmt));
    chunks.push(writeStr(entry.namespace));
    chunks.push(writeStr(entry.tablespace));
    chunks.push(writeStr(entry.tableam));
    if (input.minor >= 16) chunks.push(writeInt(entry.relkind));
    chunks.push(writeStr(entry.owner));
    chunks.push(writeStr(entry.withOids));
    for (const dep of entry.deps) chunks.push(writeStr(dep));
    chunks.push(writeStr(null));
    const offset = Buffer.alloc(9);
    offset[0] = entry.offsetFlag;
    offset.writeUInt32LE(entry.offset, 1);
    chunks.push(offset);
  }
  chunks.push(input.blocks);
  return Buffer.concat(chunks);
}

function dataBlock(dumpId: number, chunks: Buffer[]): Buffer {
  const parts = [Buffer.from([1]), writeInt(dumpId)];
  for (const chunk of chunks) {
    parts.push(writeInt(chunk.length), chunk);
  }
  parts.push(writeInt(0));
  return Buffer.concat(parts);
}

function blobBlock(dumpId: number, oid: number, chunks: Buffer[]): Buffer {
  const parts = [Buffer.from([3]), writeInt(dumpId), writeInt(oid)];
  for (const chunk of chunks) {
    parts.push(writeInt(chunk.length), chunk);
  }
  parts.push(writeInt(0), writeInt(0));
  return Buffer.concat(parts);
}

function entry(overrides: Partial<BuiltEntry> & Pick<BuiltEntry, "dumpId" | "desc" | "tag">): BuiltEntry {
  return {
    hadDumper: 0,
    tableoid: "1259",
    oid: "16384",
    section: 2,
    defn: "",
    dropStmt: null,
    copyStmt: null,
    namespace: "t_zzz_api",
    tablespace: null,
    tableam: null,
    relkind: 114,
    owner: "postgres",
    withOids: "false",
    deps: [],
    offsetFlag: 3,
    offset: 0,
    ...overrides,
  };
}

const morning = [11, 4, 9, 14, 11, 126, 0];
const evening = [58, 41, 18, 14, 11, 126, -1];
const copyData = [Buffer.from("1\thello\n"), Buffer.from("2\tgrace\n")];

function sharedPair(minor: 15 | 16): { before: Buffer; shifted: Buffer } {
  const before = buildArchive({
    minor,
    timestamps: morning,
    entries: [
      entry({
        dumpId: 4,
        desc: "SCHEMA",
        tag: "t_zzz_api",
        tableoid: "2615",
        oid: "16387",
        defn: "CREATE SCHEMA t_zzz_api;",
        namespace: null,
        relkind: 0,
        deps: ["70"],
        offset: 0,
      }),
      entry({
        dumpId: 10,
        desc: "TABLE",
        tag: "users",
        oid: "16388",
        defn: "CREATE TABLE t_zzz_api.users (\n    id integer\n);",
        deps: ["4", "70"],
        offset: 80,
      }),
      entry({
        dumpId: 999,
        hadDumper: 1,
        desc: "TABLE DATA",
        tag: "users",
        tableoid: "0",
        oid: "16388",
        defn: "",
        copyStmt: "COPY t_zzz_api.users (id) FROM stdin;",
        deps: ["10", "4"],
        offsetFlag: 2,
        offset: 400,
      }),
    ],
    blocks: dataBlock(999, copyData),
  });
  const shifted = buildArchive({
    minor,
    timestamps: evening,
    entries: [
      entry({
        dumpId: 8,
        desc: "SCHEMA",
        tag: "t_zzz_api",
        tableoid: "2615",
        oid: "16387",
        defn: "CREATE SCHEMA t_zzz_api;",
        namespace: null,
        relkind: 0,
        deps: ["74"],
        offset: 12,
      }),
      entry({
        dumpId: 14,
        desc: "TABLE",
        tag: "users",
        oid: "16388",
        defn: "CREATE TABLE t_zzz_api.users (\n    id integer\n);",
        deps: ["74", "8"],
        offset: 90,
      }),
      entry({
        dumpId: 1003,
        hadDumper: 1,
        desc: "TABLE DATA",
        tag: "users",
        tableoid: "0",
        oid: "16388",
        defn: "",
        copyStmt: "COPY t_zzz_api.users (id) FROM stdin;",
        deps: ["8", "14"],
        offsetFlag: 2,
        offset: 880,
      }),
    ],
    blocks: dataBlock(1003, copyData),
  });
  return { before, shifted };
}

test("shared-cluster dump ids and offsets do not change the fingerprint", () => {
  for (const minor of [16, 15] as const) {
    const { before, shifted } = sharedPair(minor);
    assert.equal(before.equals(shifted), false);
    assert.equal(
      fingerprintCustomDumpBytes(before),
      fingerprintCustomDumpBytes(shifted),
      `archive 1.${String(minor)}`,
    );
  }
});

test("a DATABASE PROPERTIES entry does not change the fingerprint", () => {
  for (const minor of [16, 15] as const) {
    const { before } = sharedPair(minor);
    const withProperties = buildArchive({
      minor,
      timestamps: evening,
      entries: [
        entry({
          dumpId: 3,
          desc: "DATABASE PROPERTIES",
          tag: "flux",
          tableoid: "1262",
          oid: "16385",
          defn: "ALTER ROLE t_bbbbbbbbbbbb_role IN DATABASE flux SET statement_timeout TO '5000ms';",
          namespace: null,
          relkind: 0,
          offset: 0,
        }),
        entry({
          dumpId: 4,
          desc: "SCHEMA",
          tag: "t_zzz_api",
          tableoid: "2615",
          oid: "16387",
          defn: "CREATE SCHEMA t_zzz_api;",
          namespace: null,
          relkind: 0,
          deps: ["70"],
          offset: 0,
        }),
        entry({
          dumpId: 10,
          desc: "TABLE",
          tag: "users",
          oid: "16388",
          defn: "CREATE TABLE t_zzz_api.users (\n    id integer\n);",
          deps: ["4", "70"],
          offset: 80,
        }),
        entry({
          dumpId: 999,
          hadDumper: 1,
          desc: "TABLE DATA",
          tag: "users",
          tableoid: "0",
          oid: "16388",
          defn: "",
          copyStmt: "COPY t_zzz_api.users (id) FROM stdin;",
          deps: ["10", "4"],
          offsetFlag: 2,
          offset: 400,
        }),
      ],
      blocks: dataBlock(999, copyData),
    });
    assert.equal(before.equals(withProperties), false);
    assert.equal(
      fingerprintCustomDumpBytes(before),
      fingerprintCustomDumpBytes(withProperties),
      `archive 1.${String(minor)}`,
    );
  }
});

test("catalog OIDs do not change the fingerprint", () => {
  for (const minor of [16, 15] as const) {
    const { before } = sharedPair(minor);
    const oidShifted = buildArchive({
      minor,
      timestamps: evening,
      entries: [
        entry({
          dumpId: 4,
          desc: "SCHEMA",
          tag: "t_zzz_api",
          tableoid: "2615",
          oid: "26387",
          defn: "CREATE SCHEMA t_zzz_api;",
          namespace: null,
          relkind: 0,
          deps: ["70"],
          offset: 0,
        }),
        entry({
          dumpId: 10,
          desc: "TABLE",
          tag: "users",
          oid: "26388",
          defn: "CREATE TABLE t_zzz_api.users (\n    id integer\n);",
          deps: ["4", "70"],
          offset: 80,
        }),
        entry({
          dumpId: 999,
          hadDumper: 1,
          desc: "TABLE DATA",
          tag: "users",
          tableoid: "0",
          oid: "26388",
          defn: "",
          copyStmt: "COPY t_zzz_api.users (id) FROM stdin;",
          deps: ["10", "4"],
          offsetFlag: 2,
          offset: 400,
        }),
      ],
      blocks: dataBlock(999, copyData),
    });
    assert.equal(before.equals(oidShifted), false);
    assert.equal(
      fingerprintCustomDumpBytes(before),
      fingerprintCustomDumpBytes(oidShifted),
      `archive 1.${String(minor)}`,
    );
  }
});

test("a real schema or data change still changes the fingerprint", () => {
  const { before } = sharedPair(16);
  const same = fingerprintCustomDumpBytes(before);

  const dataChanged = buildArchive({
    minor: 16,
    timestamps: morning,
    entries: [
      entry({
        dumpId: 4,
        desc: "SCHEMA",
        tag: "t_zzz_api",
        tableoid: "2615",
        oid: "16387",
        defn: "CREATE SCHEMA t_zzz_api;",
        namespace: null,
        relkind: 0,
        deps: ["70"],
      }),
      entry({
        dumpId: 10,
        desc: "TABLE",
        tag: "users",
        oid: "16388",
        defn: "CREATE TABLE t_zzz_api.users (\n    id integer\n);",
        deps: ["4", "70"],
      }),
      entry({
        dumpId: 999,
        hadDumper: 1,
        desc: "TABLE DATA",
        tag: "users",
        tableoid: "0",
        oid: "16388",
        copyStmt: "COPY t_zzz_api.users (id) FROM stdin;",
        deps: ["10", "4"],
        offsetFlag: 2,
        offset: 400,
      }),
    ],
    blocks: dataBlock(999, [Buffer.from("1\thello\n"), Buffer.from("2\tada\n")]),
  });
  assert.notEqual(fingerprintCustomDumpBytes(dataChanged), same);

  const schemaChanged = buildArchive({
    minor: 16,
    timestamps: morning,
    entries: [
      entry({
        dumpId: 4,
        desc: "SCHEMA",
        tag: "t_zzz_api",
        tableoid: "2615",
        oid: "16387",
        defn: "CREATE SCHEMA t_zzz_api;",
        namespace: null,
        relkind: 0,
        deps: ["70"],
      }),
      entry({
        dumpId: 10,
        desc: "TABLE",
        tag: "users",
        oid: "16388",
        defn: "CREATE TABLE t_zzz_api.users (\n    id integer,\n    email text\n);",
        deps: ["4", "70"],
      }),
      entry({
        dumpId: 999,
        hadDumper: 1,
        desc: "TABLE DATA",
        tag: "users",
        tableoid: "0",
        oid: "16388",
        copyStmt: "COPY t_zzz_api.users (id, email) FROM stdin;",
        deps: ["10", "4"],
        offsetFlag: 2,
        offset: 400,
      }),
    ],
    blocks: dataBlock(999, copyData),
  });
  assert.notEqual(fingerprintCustomDumpBytes(schemaChanged), same);

  const relkindChanged = buildArchive({
    minor: 16,
    timestamps: morning,
    entries: [
      entry({
        dumpId: 4,
        desc: "SCHEMA",
        tag: "t_zzz_api",
        tableoid: "2615",
        oid: "16387",
        defn: "CREATE SCHEMA t_zzz_api;",
        namespace: null,
        relkind: 0,
        deps: ["70"],
      }),
      entry({
        dumpId: 10,
        desc: "TABLE",
        tag: "users",
        oid: "16388",
        defn: "CREATE TABLE t_zzz_api.users (\n    id integer\n);",
        relkind: 118,
        deps: ["4", "70"],
      }),
      entry({
        dumpId: 999,
        hadDumper: 1,
        desc: "TABLE DATA",
        tag: "users",
        tableoid: "0",
        oid: "16388",
        copyStmt: "COPY t_zzz_api.users (id) FROM stdin;",
        deps: ["10", "4"],
        offsetFlag: 2,
        offset: 400,
      }),
    ],
    blocks: dataBlock(999, copyData),
  });
  assert.notEqual(fingerprintCustomDumpBytes(relkindChanged), same);

  const ownerChanged = buildArchive({
    minor: 16,
    timestamps: morning,
    entries: [
      entry({
        dumpId: 4,
        desc: "SCHEMA",
        tag: "t_zzz_api",
        tableoid: "2615",
        oid: "16387",
        defn: "CREATE SCHEMA t_zzz_api;",
        namespace: null,
        relkind: 0,
        deps: ["70"],
      }),
      entry({
        dumpId: 10,
        desc: "TABLE",
        tag: "users",
        oid: "16388",
        defn: "CREATE TABLE t_zzz_api.users (\n    id integer\n);",
        owner: "t_zzz_ddl",
        deps: ["4", "70"],
      }),
      entry({
        dumpId: 999,
        hadDumper: 1,
        desc: "TABLE DATA",
        tag: "users",
        tableoid: "0",
        oid: "16388",
        copyStmt: "COPY t_zzz_api.users (id) FROM stdin;",
        deps: ["10", "4"],
        offsetFlag: 2,
        offset: 400,
      }),
    ],
    blocks: dataBlock(999, copyData),
  });
  assert.notEqual(fingerprintCustomDumpBytes(ownerChanged), same);
});

test("external dependency ids are ignored and a new external dependency counts", () => {
  const { before } = sharedPair(16);
  const extraExternal = buildArchive({
    minor: 16,
    timestamps: morning,
    entries: [
      entry({
        dumpId: 4,
        desc: "SCHEMA",
        tag: "t_zzz_api",
        tableoid: "2615",
        oid: "16387",
        defn: "CREATE SCHEMA t_zzz_api;",
        namespace: null,
        relkind: 0,
        deps: ["70", "71"],
      }),
      entry({
        dumpId: 10,
        desc: "TABLE",
        tag: "users",
        oid: "16388",
        defn: "CREATE TABLE t_zzz_api.users (\n    id integer\n);",
        deps: ["4", "70"],
      }),
      entry({
        dumpId: 999,
        hadDumper: 1,
        desc: "TABLE DATA",
        tag: "users",
        tableoid: "0",
        oid: "16388",
        copyStmt: "COPY t_zzz_api.users (id) FROM stdin;",
        deps: ["10", "4"],
        offsetFlag: 2,
        offset: 400,
      }),
    ],
    blocks: dataBlock(999, copyData),
  });
  assert.notEqual(
    fingerprintCustomDumpBytes(extraExternal),
    fingerprintCustomDumpBytes(before),
  );
});

test("large-object bytes are fingerprinted without their dump id or object OID", () => {
  const lo = Buffer.from("blob-bytes");
  const first = buildArchive({
    minor: 16,
    timestamps: morning,
    entries: [
      entry({
        dumpId: 20,
        hadDumper: 1,
        desc: "BLOBS",
        tag: "BLOBS",
        tableoid: "0",
        oid: "0",
        namespace: null,
        relkind: 0,
        offsetFlag: 2,
        offset: 10,
      }),
    ],
    blocks: blobBlock(20, 16390, [lo]),
  });
  const shifted = buildArchive({
    minor: 16,
    timestamps: evening,
    entries: [
      entry({
        dumpId: 24,
        hadDumper: 1,
        desc: "BLOBS",
        tag: "BLOBS",
        tableoid: "0",
        oid: "0",
        namespace: null,
        relkind: 0,
        offsetFlag: 2,
        offset: 99,
      }),
    ],
    blocks: blobBlock(24, 26390, [lo]),
  });
  assert.equal(fingerprintCustomDumpBytes(first), fingerprintCustomDumpBytes(shifted));
  const changed = buildArchive({
    minor: 16,
    timestamps: morning,
    entries: [
      entry({
        dumpId: 20,
        hadDumper: 1,
        desc: "BLOBS",
        tag: "BLOBS",
        tableoid: "0",
        oid: "0",
        namespace: null,
        relkind: 0,
        offsetFlag: 2,
        offset: 10,
      }),
    ],
    blocks: blobBlock(20, 16390, [Buffer.from("blob-byte!")]),
  });
  assert.notEqual(fingerprintCustomDumpBytes(first), fingerprintCustomDumpBytes(changed));
});

test("archive 1.15 and 1.16 of the same entries fingerprint differently", () => {
  const v15 = sharedPair(15).before;
  const v16 = sharedPair(16).before;
  assert.notEqual(fingerprintCustomDumpBytes(v15), fingerprintCustomDumpBytes(v16));
});

test("a truncated archive is rejected", () => {
  const { before } = sharedPair(16);
  assert.throws(() => fingerprintCustomDumpBytes(before.subarray(0, 30)), DumpFingerprintError);
  assert.throws(() => fingerprintCustomDumpBytes(Buffer.from("PGDMP")), DumpFingerprintError);
});

/**
 * Real `pg_dump --schema=t_zzz_api --no-owner --no-acl` archives from one
 * database. `shared-*` is PostgreSQL 16.16 (custom format 1.15). `pg17-shared-*`
 * is PostgreSQL 17.12 (custom format 1.16, the v2_shared backup format).
 *
 * Each set is: a base dump, the same schema dumped again a second later, a
 * dump after `CREATE TABLE t_early_api.noise` (dump ids move; restore SQL
 * matches), a dump after restoring that base archive into a fresh database
 * (catalog OIDs move; restore SQL matches), a dump after
 * `UPDATE t_zzz_api.posts SET body = 'changed'`, and a dump after that value
 * is restored and `posts.extra integer` is added.
 *
 * `pg_restore` SQL for the base, other-tenant, and OID-restored dumps matches
 * once the per-run `\restrict` token `pg_restore` prints is ignored. That
 * token is not stored in the custom archive.
 */
async function assertRealSharedDumpSet(prefix: string): Promise<void> {
  const read = (name: string) => readFile(path.join(fixtures, `${prefix}${name}.dump`));
  const [base, later, other, oidRestored, data, schema] = await Promise.all([
    read("unchanged-base"),
    read("unchanged-later"),
    read("unchanged-other-tenant"),
    read("unchanged-oid-restored"),
    read("data-changed"),
    read("schema-changed"),
  ]);
  const baseFingerprint = fingerprintCustomDumpBytes(base);
  assert.equal(fingerprintCustomDumpBytes(later), baseFingerprint);
  assert.equal(fingerprintCustomDumpBytes(other), baseFingerprint);
  assert.equal(fingerprintCustomDumpBytes(oidRestored), baseFingerprint);
  assert.notEqual(fingerprintCustomDumpBytes(data), baseFingerprint);
  assert.notEqual(fingerprintCustomDumpBytes(schema), baseFingerprint);
  assert.notEqual(fingerprintCustomDumpBytes(data), fingerprintCustomDumpBytes(schema));
  assert.equal(
    await fingerprintCustomDumpFile(path.join(fixtures, `${prefix}unchanged-other-tenant.dump`)),
    baseFingerprint,
  );
  assert.equal(
    await fingerprintCustomDumpFile(path.join(fixtures, `${prefix}unchanged-oid-restored.dump`)),
    baseFingerprint,
  );
}

async function assertRoleSettingDumpPair(prefix: string): Promise<void> {
  const base = await readFile(path.join(fixtures, `${prefix}unchanged-role-base.dump`));
  const withSetting = await readFile(
    path.join(fixtures, `${prefix}unchanged-role-setting.dump`),
  );
  const baseFingerprint = fingerprintCustomDumpBytes(base);
  assert.equal(fingerprintCustomDumpBytes(withSetting), baseFingerprint);
  assert.equal(
    await fingerprintCustomDumpFile(
      path.join(fixtures, `${prefix}unchanged-role-setting.dump`),
    ),
    baseFingerprint,
  );
}

test("unchanged pg_dump 16 of a shared schema matches dump-id shifts and OID restore", async () => {
  await assertRealSharedDumpSet("shared-");
});

test("unchanged pg_dump 17 of a shared schema matches dump-id shifts and OID restore", async () => {
  await assertRealSharedDumpSet("pg17-shared-");
});

test("unchanged pg_dump 16 matches after another role gets an IN DATABASE setting", async () => {
  await assertRoleSettingDumpPair("shared-");
});

test("unchanged pg_dump 17 matches after another role gets an IN DATABASE setting", async () => {
  await assertRoleSettingDumpPair("pg17-shared-");
});

test("file fingerprint matches the in-memory fingerprint", async () => {
  const { before } = sharedPair(16);
  const dir = await mkdtemp(path.join(tmpdir(), "flux-fp-"));
  const dumpPath = path.join(dir, "backup.dump");
  await writeFile(dumpPath, before);
  assert.equal(await fingerprintCustomDumpFile(dumpPath), fingerprintCustomDumpBytes(before));
  const sidecar = formatFingerprintSidecar(fingerprintCustomDumpBytes(before));
  assert.equal(parseFingerprintSidecar(sidecar), fingerprintCustomDumpBytes(before));
  assert.equal(sidecar.startsWith(`${BACKUP_FINGERPRINT_SIDECAR_VERSION} `), true);
  assert.equal(parseFingerprintSidecar(`flux-pgdump-custom-v3 ${"ab".repeat(32)}\n`), null);
  assert.equal(parseFingerprintSidecar(`flux-pgdump-custom-v2 ${"ab".repeat(32)}\n`), null);
  assert.equal(parseFingerprintSidecar(`flux-pgdump-custom-v1 ${"ab".repeat(32)}\n`), null);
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
  const archive = sharedPair(16).before;
  await writeFile(dumpPath, archive);
  await writeFingerprintSidecar(dumpPath, fingerprintCustomDumpBytes(archive));
  await purgeBackupArtifacts({ id: backupId, projectId, offsiteKey: null }, storage);
  await assert.rejects(() => access(dumpPath, constants.F_OK), { code: "ENOENT" });
  await assert.rejects(() => access(fingerprintSidecarPath(dumpPath), constants.F_OK), {
    code: "ENOENT",
  });
  await rm(dir, { recursive: true, force: true });
});
