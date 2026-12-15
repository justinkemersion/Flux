/**
 * Content fingerprint for Flux backup archives.
 *
 * Flux stores PostgreSQL custom-format dumps (`pg_dump -Fc`) for both engines:
 * v1 dedicated streams `pg_dump -Fc` from the project container (archive 1.15
 * on Postgres 16), and v2 shared runs `pg_dump -Fc --schema=… --no-owner
 * --no-acl` with the control-plane client (archive 1.16 on Postgres 17).
 *
 * Custom format does not embed a plain-text `\restrict` key (that exists only
 * for plain and tar output). Compressed members are zlib `deflateInit`
 * streams, which do not store a gzip mtime, so identical table data compresses
 * to identical bytes. The only per-run fields are the seven local-time
 * integers written by `WriteHead` (`tm_sec`, `tm_min`, `tm_hour`, `tm_mday`,
 * `tm_mon`, `tm_year`, `tm_isdst`). They are fixed width, so TOC offsets stay
 * stable. `pg_restore --list`'s "Archive created at" line is derived from
 * those integers at read time; it is not a second copy in the file.
 *
 * The fingerprint is SHA-256 of the archive with those seven integers zeroed.
 * That covers the TOC and the data blocks, and it ignores dump-timestamp
 * noise. A compressor or pg_dump version change alters other header bytes and
 * is treated as a content change, which stores a fresh backup.
 *
 * The digest is stored in a sidecar `<dump-path>.fingerprint` (`flux-pgdump-custom-v1`
 * plus 64 hex chars). The catalog has `checksum_sha256` for the raw file
 * bytes, which still include the timestamp, so it cannot hold this digest.
 * No catalog migration. Backups written before sidecars exist are hashed from
 * the local dump on first comparison.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";

export const BACKUP_FINGERPRINT_SIDECAR_VERSION = "flux-pgdump-custom-v1";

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
  const match = /^flux-pgdump-custom-v1 ([a-f0-9]{64})$/.exec(text.trim());
  return match?.[1] ?? null;
}

/**
 * Byte range of the seven header timestamp integers.
 * Layout follows `WriteHead` / `ReadHead` in PostgreSQL `pg_backup_archiver.c`.
 */
export function customDumpTimestampSpan(header: Buffer): { start: number; length: number } {
  if (header.length < 5 || header.subarray(0, 5).toString("ascii") !== "PGDMP") {
    throw new DumpFingerprintError("Not a PostgreSQL custom-format archive.");
  }
  let offset = 5;
  const need = (n: number) => {
    if (offset + n > header.length) {
      throw new DumpFingerprintError("Custom archive header is truncated.");
    }
  };
  need(2);
  const major = header[offset]!;
  const minor = header[offset + 1]!;
  offset += 2;
  const newerThan10 = major > 1 || (major === 1 && minor > 0);
  if (newerThan10) {
    need(1);
    offset += 1;
  }
  need(1);
  const intSize = header[offset]!;
  offset += 1;
  if (intSize < 1 || intSize > 8) {
    throw new DumpFingerprintError(`Unsupported custom archive integer size ${String(intSize)}.`);
  }
  const atLeast = (maj: number, min: number) =>
    major > maj || (major === maj && minor >= min);

  if (atLeast(1, 7)) {
    need(1);
    offset += 1;
  }
  need(1);
  offset += 1;
  if (atLeast(1, 15)) {
    need(1);
    offset += 1;
  } else if (atLeast(1, 2)) {
    if (major === 1 && minor < 4) {
      need(1);
      offset += 1;
    } else {
      need(intSize);
      offset += intSize;
    }
  }
  if (!atLeast(1, 4)) {
    throw new DumpFingerprintError(
      `Custom archive ${String(major)}.${String(minor)} has no header timestamp.`,
    );
  }
  const length = 7 * intSize;
  need(length);
  return { start: offset, length };
}

export function fingerprintCustomDumpBytes(archive: Buffer): string {
  const span = customDumpTimestampSpan(archive);
  const hash = createHash("sha256");
  hash.update(archive.subarray(0, span.start));
  hash.update(Buffer.alloc(span.length));
  hash.update(archive.subarray(span.start + span.length));
  return hash.digest("hex");
}

export async function fingerprintCustomDumpFile(filePath: string): Promise<string> {
  const fh = await open(filePath, "r");
  let span: { start: number; length: number };
  try {
    const header = Buffer.alloc(128);
    const { bytesRead } = await fh.read(header, 0, header.length, 0);
    span = customDumpTimestampSpan(header.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
  const hash = createHash("sha256");
  if (span.start > 0) {
    await hashFileRange(hash, filePath, 0, span.start);
  }
  hash.update(Buffer.alloc(span.length));
  await hashFileRange(hash, filePath, span.start + span.length, Infinity);
  return hash.digest("hex");
}

function hashFileRange(
  hash: ReturnType<typeof createHash>,
  filePath: string,
  start: number,
  endExclusive: number,
): Promise<void> {
  const stream =
    endExclusive === Infinity
      ? createReadStream(filePath, { start })
      : createReadStream(filePath, { start, end: endExclusive - 1 });
  return new Promise((resolve, reject) => {
    stream.on("data", (chunk: Buffer | string) => {
      hash.update(chunk);
    });
    stream.once("error", reject);
    stream.once("end", () => resolve());
  });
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
