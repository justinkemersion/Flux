/**
 * Content fingerprint for Flux backup archives.
 *
 * Flux stores PostgreSQL custom-format dumps (`pg_dump -Fc`) for both engines:
 * v1 dedicated streams `pg_dump -Fc` from the project container (archive 1.15
 * on Postgres 16), and v2 shared runs `pg_dump -Fc --schema=… --no-owner
 * --no-acl` with the control-plane client (archive 1.16 on Postgres 17).
 *
 * `pg_dump` assigns dump IDs while scanning the whole database, then writes
 * only the selected schema. On `v2_shared` an object created in another tenant
 * consumes IDs and shifts later ones in this project's archive (table data,
 * constraints, policies, and the archive's own ENCODING entries). `pg_dump`
 * also sorts each entry's dependency list by those raw IDs, so the list order
 * changes when an ID crosses another. File offsets move when a dependency's
 * decimal form gains a digit. None of that is schema or row data: `pg_restore`
 * SQL for the tenant stays the same.
 *
 * The fingerprint hashes schema text, owners, and table-data bytes.
 * Header timestamps are skipped. Dump IDs are rewritten to each kept entry's
 * position in this archive, dependency lists are sorted after that rewrite,
 * and IDs that point outside the kept entries are counted and then dropped.
 * Offsets are not hashed. Catalog object OIDs (`pg_restore -l` prints them
 * beside each TOC entry) are not hashed: dropping and recreating the same
 * schema, or restoring it into a cluster, assigns new OIDs while `pg_restore`
 * SQL stays the same. Large-object OIDs are skipped the same way; the blob
 * bytes still count, in sorted order. `DATABASE` and `DATABASE PROPERTIES`
 * TOC entries are omitted, and later entries are renumbered without them.
 * `pg_dump --schema` still writes those cluster entries, and `DATABASE
 * PROPERTIES` records every `ALTER ROLE … IN DATABASE` setting on the shared
 * database. Provisioning another tenant adds such a setting, which changes
 * this project's archive while `pg_restore -f -` SQL stays the same: that SQL
 * prints database properties only with `--create`. Compressed members are
 * zlib `deflateInit` streams (no gzip mtime), so identical rows hash the same
 * while a compressor or `pg_dump` version change still stores a fresh backup.
 * Custom format has no `\restrict` key; `pg_restore` prints one only when it
 * emits SQL.
 *
 * The digest is stored in a sidecar `<dump-path>.fingerprint`
 * (`flux-pgdump-custom-v4` plus 64 hex chars). Earlier sidecars do not match
 * this digest: v1 hashed the raw archive with header timestamps zeroed, v2
 * included catalog OIDs, and v3 included `DATABASE` and `DATABASE PROPERTIES`.
 * The reader rejects them and the scheduler hashes the local dump again. The
 * catalog `checksum_sha256` is still the raw file hash. No catalog migration.
 */
import { createHash, type Hash } from "node:crypto";
import { readSync } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";

export const BACKUP_FINGERPRINT_SIDECAR_VERSION = "flux-pgdump-custom-v4";

const MIN_ARCHIVE_MINOR = 15;
const MAX_ARCHIVE_MINOR = 16;
const MAX_TOC_ENTRIES = 1_000_000;
const MAX_DEPENDENCIES = 100_000;
const MAX_FIELD_BYTES = 128 * 1024 * 1024;
const BLK_DATA = 1;
const BLK_BLOBS = 3;

export class DumpFingerprintError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DumpFingerprintError";
  }
}

export function fingerprintSidecarPath(dumpPath: string): string {
  return `${dumpPath}.fingerprint`;
}

export function formatFingerprintSidecar(fingerprint: string): string {
  return `${BACKUP_FINGERPRINT_SIDECAR_VERSION} ${fingerprint}\n`;
}

export function parseFingerprintSidecar(text: string): string | null {
  const match = new RegExp(
    `^${BACKUP_FINGERPRINT_SIDECAR_VERSION} ([a-f0-9]{64})$`,
  ).exec(text.trim());
  return match?.[1] ?? null;
}

interface ArchiveReader {
  readonly remaining: number;
  eof(): boolean;
  read(n: number): Buffer;
}

class BufferArchiveReader implements ArchiveReader {
  private pos = 0;

  constructor(private readonly buf: Buffer) {}

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  eof(): boolean {
    return this.remaining === 0;
  }

  read(n: number): Buffer {
    assertReadSize(n, this.remaining);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

class FdArchiveReader implements ArchiveReader {
  private pos = 0;

  constructor(
    private readonly fd: number,
    private readonly size: number,
  ) {}

  get remaining(): number {
    return this.size - this.pos;
  }

  eof(): boolean {
    return this.remaining === 0;
  }

  read(n: number): Buffer {
    assertReadSize(n, this.remaining);
    const out = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const nread = readSync(this.fd, out, got, n - got, null);
      if (nread === 0) {
        throw new DumpFingerprintError("Custom archive is truncated.");
      }
      got += nread;
    }
    this.pos += n;
    return out;
  }
}

function assertReadSize(n: number, remaining: number): void {
  if (!Number.isInteger(n) || n < 0) {
    throw new DumpFingerprintError("Custom archive read size is invalid.");
  }
  if (n > remaining) {
    throw new DumpFingerprintError("Custom archive is truncated.");
  }
  if (n > MAX_FIELD_BYTES) {
    throw new DumpFingerprintError("Custom archive field is too large to fingerprint.");
  }
}

function readInt(reader: ArchiveReader, intSize: number): number {
  const sign = reader.read(1)[0]!;
  let value = 0;
  let mul = 1;
  for (let i = 0; i < intSize; i++) {
    value += reader.read(1)[0]! * mul;
    mul *= 256;
  }
  if (sign !== 0) value = -value;
  if (!Number.isSafeInteger(value)) {
    throw new DumpFingerprintError("Custom archive integer is out of range.");
  }
  return value;
}

function readStr(reader: ArchiveReader, intSize: number): Buffer | null {
  const len = readInt(reader, intSize);
  if (len < 0) return null;
  if (len === 0) return Buffer.alloc(0);
  return reader.read(len);
}

interface ArchiveHeader {
  major: number;
  minor: number;
  rev: number;
  intSize: number;
  offSize: number;
  format: number;
  compression: number;
  database: Buffer | null;
  remoteVersion: Buffer | null;
  dumpVersion: Buffer | null;
}

function readHeader(reader: ArchiveReader): ArchiveHeader {
  const magic = reader.read(5);
  if (magic.toString("ascii") !== "PGDMP") {
    throw new DumpFingerprintError("Not a PostgreSQL custom-format archive.");
  }
  const major = reader.read(1)[0]!;
  const minor = reader.read(1)[0]!;
  if (major !== 1 || minor < MIN_ARCHIVE_MINOR || minor > MAX_ARCHIVE_MINOR) {
    throw new DumpFingerprintError(
      `Unsupported custom archive version ${String(major)}.${String(minor)}.`,
    );
  }
  const rev = reader.read(1)[0]!;
  const intSize = reader.read(1)[0]!;
  if (intSize < 1 || intSize > 4) {
    throw new DumpFingerprintError(
      `Unsupported custom archive integer size ${String(intSize)}.`,
    );
  }
  const offSize = reader.read(1)[0]!;
  if (offSize < 1 || offSize > 8) {
    throw new DumpFingerprintError(
      `Unsupported custom archive offset size ${String(offSize)}.`,
    );
  }
  const format = reader.read(1)[0]!;
  if (format !== 1) {
    throw new DumpFingerprintError("Not a PostgreSQL custom-format archive.");
  }
  const compression = reader.read(1)[0]!;
  for (let i = 0; i < 7; i++) readInt(reader, intSize);
  return {
    major,
    minor,
    rev,
    intSize,
    offSize,
    format,
    compression,
    database: readStr(reader, intSize),
    remoteVersion: readStr(reader, intSize),
    dumpVersion: readStr(reader, intSize),
  };
}

interface TocEntry {
  dumpId: number;
  hadDumper: number;
  tableoid: Buffer | null;
  oid: Buffer | null;
  tag: Buffer | null;
  desc: Buffer | null;
  section: number;
  defn: Buffer | null;
  dropStmt: Buffer | null;
  copyStmt: Buffer | null;
  namespace: Buffer | null;
  tablespace: Buffer | null;
  tableam: Buffer | null;
  /** Present on archive 1.16 (Postgres 17). Null on 1.15. */
  relkind: number | null;
  owner: Buffer | null;
  withOids: Buffer | null;
  deps: number[];
}

function readDependencies(reader: ArchiveReader, intSize: number): number[] {
  const deps: number[] = [];
  for (;;) {
    const raw = readStr(reader, intSize);
    if (raw === null) return deps;
    if (deps.length >= MAX_DEPENDENCIES) {
      throw new DumpFingerprintError("Custom archive dependency list is too long.");
    }
    const text = raw.toString("ascii");
    if (!/^[1-9]\d*$/.test(text)) {
      throw new DumpFingerprintError("Custom archive dependency id is invalid.");
    }
    const id = Number(text);
    if (!Number.isSafeInteger(id)) {
      throw new DumpFingerprintError("Custom archive dependency id is invalid.");
    }
    deps.push(id);
  }
}

function readToc(reader: ArchiveReader, header: ArchiveHeader): TocEntry[] {
  const count = readInt(reader, header.intSize);
  if (count < 0 || count > MAX_TOC_ENTRIES) {
    throw new DumpFingerprintError("Custom archive table of contents is invalid.");
  }
  const entries: TocEntry[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < count; i++) {
    const dumpId = readInt(reader, header.intSize);
    if (dumpId <= 0 || seen.has(dumpId)) {
      throw new DumpFingerprintError(
        `Custom archive dump id ${String(dumpId)} is invalid.`,
      );
    }
    seen.add(dumpId);
    const hadDumper = readInt(reader, header.intSize);
    const tableoid = readStr(reader, header.intSize);
    const oid = readStr(reader, header.intSize);
    const tag = readStr(reader, header.intSize);
    const desc = readStr(reader, header.intSize);
    const section = readInt(reader, header.intSize);
    const defn = readStr(reader, header.intSize);
    const dropStmt = readStr(reader, header.intSize);
    const copyStmt = readStr(reader, header.intSize);
    const namespace = readStr(reader, header.intSize);
    const tablespace = readStr(reader, header.intSize);
    const tableam = readStr(reader, header.intSize);
    const relkind = header.minor >= 16 ? readInt(reader, header.intSize) : null;
    const owner = readStr(reader, header.intSize);
    const withOids = readStr(reader, header.intSize);
    const deps = readDependencies(reader, header.intSize);
    reader.read(1 + header.offSize);
    entries.push({
      dumpId,
      hadDumper,
      tableoid,
      oid,
      tag,
      desc,
      section,
      defn,
      dropStmt,
      copyStmt,
      namespace,
      tablespace,
      tableam,
      relkind,
      owner,
      withOids,
      deps,
    });
  }
  return entries;
}

function addInt(hash: Hash, value: number): void {
  if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    throw new DumpFingerprintError("Fingerprint integer is out of range.");
  }
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(value);
  hash.update(buf);
}

function addStr(hash: Hash, value: Buffer | null): void {
  if (value === null) {
    addInt(hash, -1);
    return;
  }
  addInt(hash, value.length);
  if (value.length > 0) hash.update(value);
}

function hashPayload(hash: Hash, reader: ArchiveReader, intSize: number): void {
  for (;;) {
    const len = readInt(reader, intSize);
    if (len === 0) {
      addInt(hash, 0);
      return;
    }
    if (len < 0) {
      throw new DumpFingerprintError("Custom archive data block length is invalid.");
    }
    addInt(hash, len);
    hash.update(reader.read(len));
  }
}

function digestPayload(reader: ArchiveReader, intSize: number): string {
  const hash = createHash("sha256");
  hashPayload(hash, reader, intSize);
  return hash.digest("hex");
}

function hashDataBlocks(
  hash: Hash,
  reader: ArchiveReader,
  header: ArchiveHeader,
  ordinalByDumpId: Map<number, number>,
): void {
  while (!reader.eof()) {
    const blockType = reader.read(1)[0]!;
    const dumpId = readInt(reader, header.intSize);
    const ordinal = ordinalByDumpId.get(dumpId);
    if (ordinal === undefined) {
      throw new DumpFingerprintError(
        `Custom archive data block ${String(dumpId)} has no table-of-contents entry.`,
      );
    }
    addInt(hash, blockType);
    addInt(hash, ordinal);
    if (blockType === BLK_DATA) {
      hashPayload(hash, reader, header.intSize);
      continue;
    }
    if (blockType === BLK_BLOBS) {
      const blobs: string[] = [];
      for (;;) {
        const oid = readInt(reader, header.intSize);
        if (oid === 0) break;
        blobs.push(digestPayload(reader, header.intSize));
      }
      blobs.sort();
      addInt(hash, blobs.length);
      for (const digest of blobs) hash.update(digest);
      continue;
    }
    throw new DumpFingerprintError(
      `Custom archive data block type ${String(blockType)} is unsupported.`,
    );
  }
}

function tocDesc(entry: TocEntry): string {
  return entry.desc?.toString("utf8") ?? "";
}

/** Cluster catalog entries `pg_dump --schema` still writes. Not tenant schema or rows. */
function isClusterPreambleEntry(entry: TocEntry): boolean {
  const desc = tocDesc(entry);
  return desc === "DATABASE" || desc === "DATABASE PROPERTIES";
}

function fingerprintReader(reader: ArchiveReader): string {
  const header = readHeader(reader);
  const entries = readToc(reader, header).filter((entry) => !isClusterPreambleEntry(entry));
  const ordinalByDumpId = new Map<number, number>();
  entries.forEach((entry, index) => {
    ordinalByDumpId.set(entry.dumpId, index + 1);
  });

  const hash = createHash("sha256");
  hash.update("flux-pgdump-custom-v4\0");
  addInt(hash, header.major);
  addInt(hash, header.minor);
  addInt(hash, header.rev);
  addInt(hash, header.intSize);
  addInt(hash, header.offSize);
  addInt(hash, header.format);
  addInt(hash, header.compression);
  addStr(hash, header.database);
  addStr(hash, header.remoteVersion);
  addStr(hash, header.dumpVersion);
  addInt(hash, entries.length);

  for (const [index, entry] of entries.entries()) {
    addInt(hash, index + 1);
    addInt(hash, entry.hadDumper);
    addStr(hash, entry.tableoid);
    addStr(hash, entry.tag);
    addStr(hash, entry.desc);
    addInt(hash, entry.section);
    addStr(hash, entry.defn);
    addStr(hash, entry.dropStmt);
    addStr(hash, entry.copyStmt);
    addStr(hash, entry.namespace);
    addStr(hash, entry.tablespace);
    addStr(hash, entry.tableam);
    if (entry.relkind !== null) addInt(hash, entry.relkind);
    addStr(hash, entry.owner);
    addStr(hash, entry.withOids);
    const internal: number[] = [];
    let external = 0;
    for (const dep of entry.deps) {
      const ordinal = ordinalByDumpId.get(dep);
      if (ordinal === undefined) external += 1;
      else internal.push(ordinal);
    }
    internal.sort((a, b) => a - b);
    addInt(hash, external);
    addInt(hash, internal.length);
    for (const ordinal of internal) addInt(hash, ordinal);
  }

  hashDataBlocks(hash, reader, header, ordinalByDumpId);
  return hash.digest("hex");
}

export function fingerprintCustomDumpBytes(archive: Buffer): string {
  return fingerprintReader(new BufferArchiveReader(archive));
}

export async function fingerprintCustomDumpFile(filePath: string): Promise<string> {
  const fh = await open(filePath, "r");
  try {
    const { size } = await fh.stat();
    return fingerprintReader(new FdArchiveReader(fh.fd, size));
  } finally {
    await fh.close();
  }
}

export async function readFingerprintSidecar(dumpPath: string): Promise<string | null> {
  try {
    const text = await readFile(fingerprintSidecarPath(dumpPath), "utf8");
    return parseFingerprintSidecar(text);
  } catch {
    return null;
  }
}

export async function writeFingerprintSidecar(
  dumpPath: string,
  fingerprint: string,
): Promise<void> {
  await writeFile(fingerprintSidecarPath(dumpPath), formatFingerprintSidecar(fingerprint));
}
