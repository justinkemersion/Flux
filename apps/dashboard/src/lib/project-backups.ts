import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  decideScheduledBackupDisposition,
  selectFailedBackupsWithNewerRestoreVerified,
  selectRestoreVerifiedBackupsForRetention,
  type BackupFreshnessClassification,
  type EffectiveBackupPolicy,
  type ScheduledBackupDisposition,
} from "@flux/core/backup-policy";
import { defaultTenantApiSchemaFromProjectId } from "@flux/core/api-schema-strategy";
import { pgRestoreRejectedReason } from "@flux/core/backup-restore-roles";
import {
  BACKUP_VERIFY_PG_RESTORE_ARGS,
  readCustomDumpSchemaSql,
} from "@/src/lib/backup-restore-run";
import { buildBackupVerifyPreRestoreSql } from "@/src/lib/backup-verify-pre-restore-sql";
import {
  RESTORE_VERIFY_SCHEMA_LIST_SQL,
  RESTORE_VERIFY_TABLE_COUNT_SQL,
  classifyRestoreVerification,
  parsePgRestoreList,
  parseRestoredSchemaList,
  type RestoreVerifyBackupKind,
  type RestoreVerifyToc,
} from "@/src/lib/backup-restore-verify-outcome";
import { probeBackupArtifactOnDisk } from "@/src/lib/backup-artifact-probe";
import {
  fingerprintCustomDumpFile,
  fingerprintSidecarPath,
  readFingerprintSidecar,
  writeFingerprintSidecar,
} from "@/src/lib/backup-dump-fingerprint";
import { backupLocks, projectBackups, projects } from "@/src/db/schema";
import {
  getBackupStorage,
  isR2OffsiteEnabled,
  isR2OffsiteStrict,
  type BackupStorage,
} from "@/src/lib/backup-storage";
import { getDb } from "@/src/lib/db";
import { getProjectManager } from "@/src/lib/flux";
import { getV2SharedTenantBackupStream } from "@/src/lib/tenant-backup-stream";
import type { BackupKind } from "@flux/core/backup-trust";
import {
  buildOffsiteObjectKey,
  formatOffsiteR2Status,
  isMissingOffsiteObjectError,
  parseOffsiteStorageConfig,
} from "@flux/core/offsite-storage";
import {
  classifyProjectBackupFreshness,
  effectivePolicyForProjectRow,
  getPlatformBackupPolicy,
  isSchedulerExcludedProject,
} from "@/src/lib/backup-platform-policy";
import { logBackupScheduler, logBackupSchedulerError } from "@/src/lib/backup-scheduler-log";

export type BackupEngineMode = "v1_dedicated" | "v2_shared";

export const BACKUP_CREATE_FAILED_SKIP_REASON =
  "Skipped because backup creation failed.";
export const BACKUP_OFFSITE_FAILED_SKIP_REASON =
  "Skipped because offsite upload failed.";

/**
 * Catalog patch for a backup that failed to create, including a strict-mode
 * offsite failure that fails the row. Validation and restore verification are
 * `skipped`. Nothing retries `status=failed`, so `pending` would sit forever.
 * A complete local backup whose non-strict offsite copy failed stays eligible
 * for validation and restore verification.
 */
export function failedBackupCatalogPatch(error: string): {
  status: "failed";
  error: string;
  artifactValidationStatus: "skipped";
  artifactValidationError: string;
  restoreVerificationStatus: "skipped";
  restoreVerificationError: string;
} {
  const reason = /offsite replication failed/i.test(error)
    ? BACKUP_OFFSITE_FAILED_SKIP_REASON
    : BACKUP_CREATE_FAILED_SKIP_REASON;
  return {
    status: "failed",
    error,
    artifactValidationStatus: "skipped",
    artifactValidationError: reason,
    restoreVerificationStatus: "skipped",
    restoreVerificationError: reason,
  };
}

export type BackupRow = typeof projectBackups.$inferSelect;

/** Catalog fields written when restore verification succeeds, including a re-verify. */
export function restoreVerifiedCatalogPatch(now: Date = new Date()): {
  restoreVerificationStatus: "restore_verified";
  restoreVerificationAt: Date;
  restoreVerificationError: null;
  artifactValidationStatus: "artifact_valid";
  artifactValidationAt: Date;
  artifactValidationError: null;
} {
  return {
    restoreVerificationStatus: "restore_verified",
    restoreVerificationAt: now,
    restoreVerificationError: null,
    artifactValidationStatus: "artifact_valid",
    artifactValidationAt: now,
    artifactValidationError: null,
  };
}

export type LocalArtifactDisplayStatus = "present" | "missing";

/** Operator-facing local artifact presence from catalog validation flags. */
export function formatLocalArtifactStatus(row: Pick<
  BackupRow,
  "status" | "artifactValidationStatus"
>): LocalArtifactDisplayStatus {
  if (row.status !== "complete") return "missing";
  if (row.artifactValidationStatus === "artifact_invalid") return "missing";
  return "present";
}

export function formatOffsiteR2StatusForRow(
  row: Pick<BackupRow, "offsiteStatus">,
): ReturnType<typeof formatOffsiteR2Status> {
  return formatOffsiteR2Status({
    r2Enabled: isR2OffsiteEnabled(),
    offsiteStatus: row.offsiteStatus,
  });
}
const execFileAsync = promisify(execFile);

/** Absolute primary artifact path on the API server (FLUX_BACKUPS_LOCAL_DIR layout). */
export function absoluteBackupArtifactPath(row: Pick<BackupRow, "projectId" | "id">): string {
  return getBackupStorage().localPathForBackup(row.projectId, row.id);
}
const CREATE_LOCK_TTL_MS = 30 * 60 * 1000;
const VERIFY_LOCK_TTL_MS = 60 * 60 * 1000;
/** Cap disk checks on GET /backups (newest-first complete rows). */
const RECONCILE_COMPLETE_BACKUPS_MAX = 20;

const RESTORE_SKIP_AFTER_ARTIFACT_FAIL =
  "Skipped because artifact validation failed.";

function catalogSha256LooksValid(checksumSha256: string | null | undefined): boolean {
  const h = checksumSha256?.trim().toLowerCase() ?? "";
  return /^[a-f0-9]{64}$/u.test(h);
}

/** Rows marked artifact-valid / restore-verified must carry a SHA256 we can re-check on disk. */
function backupClaimsTrustedArtifact(row: BackupRow): boolean {
  return (
    row.restoreVerificationStatus === "restore_verified" ||
    row.artifactValidationStatus === "artifact_valid"
  );
}

/** Drizzle `db.execute` may resolve to a row array or a node-pg {@link QueryResult}. */
function rawSqlReturningRowCount(raw: unknown): number {
  if (Array.isArray(raw)) return raw.length;
  if (raw && typeof raw === "object") {
    const r = raw as { rows?: unknown[]; rowCount?: number };
    if (Array.isArray(r.rows)) return r.rows.length;
    if (typeof r.rowCount === "number" && Number.isFinite(r.rowCount)) {
      return r.rowCount;
    }
  }
  return 0;
}

function lockExpiryFromNow(ttlMs: number): Date {
  return new Date(Date.now() + ttlMs);
}

async function acquireBackupLock(input: {
  lockKey: string;
  operation: "create" | "verify";
  projectId: string;
  backupId?: string;
  ttlMs: number;
}): Promise<void> {
  const db = getDb();
  const expiresAt = lockExpiryFromNow(input.ttlMs);
  const result = await db.execute(sql`
    INSERT INTO backup_locks (lock_key, operation, project_id, backup_id, claimed_at, expires_at)
    VALUES (${input.lockKey}, ${input.operation}, ${input.projectId}::uuid, ${input.backupId ?? null}::uuid, NOW(), ${expiresAt})
    ON CONFLICT (lock_key) DO UPDATE
      SET operation = EXCLUDED.operation,
          project_id = EXCLUDED.project_id,
          backup_id = EXCLUDED.backup_id,
          claimed_at = NOW(),
          expires_at = EXCLUDED.expires_at
    WHERE backup_locks.expires_at < NOW()
    RETURNING lock_key;
  `);
  if (rawSqlReturningRowCount(result) === 0) {
    throw new Error(`Operation already running for lock ${input.lockKey}.`);
  }
}

async function releaseBackupLock(lockKey: string): Promise<void> {
  const db = getDb();
  await db.delete(backupLocks).where(eq(backupLocks.lockKey, lockKey));
}

export async function listBackupsForProject(
  projectId: string,
): Promise<BackupRow[]> {
  const db = getDb();
  return db
    .select()
    .from(projectBackups)
    .where(eq(projectBackups.projectId, projectId))
    .orderBy(desc(projectBackups.createdAt));
}

async function markBackupArtifactInvalidFromReconcile(
  row: BackupRow,
  artifactError: string,
): Promise<BackupRow | null> {
  const canonical = absoluteBackupArtifactPath(row);
  const storedNorm = row.localPath?.trim()
    ? path.normalize(row.localPath.trim())
    : "";
  if (
    row.artifactValidationStatus === "artifact_invalid" &&
    row.artifactValidationError === artifactError &&
    row.restoreVerificationStatus === "skipped" &&
    row.restoreVerificationError === RESTORE_SKIP_AFTER_ARTIFACT_FAIL &&
    storedNorm === path.normalize(canonical)
  ) {
    return null;
  }

  const db = getDb();
  const [updated] = await db
    .update(projectBackups)
    .set({
      artifactValidationStatus: "artifact_invalid",
      artifactValidationError: artifactError,
      artifactValidationAt: new Date(),
      restoreVerificationStatus: "skipped",
      restoreVerificationError: RESTORE_SKIP_AFTER_ARTIFACT_FAIL,
      restoreVerificationAt: null,
      localPath: canonical,
    })
    .where(eq(projectBackups.id, row.id))
    .returning();
  return updated ?? null;
}

/**
 * Reconcile DB artifact / restore-verify flags with on-disk truth for recent complete backups.
 * Call from GET backups so CLI/UI trust classification matches storage.
 */
export async function reconcileListedBackupArtifacts(
  rows: BackupRow[],
): Promise<BackupRow[]> {
  const completeOrdered = rows.filter((r) => r.status === "complete");
  const slice = completeOrdered.slice(0, RECONCILE_COMPLETE_BACKUPS_MAX);
  const byId = new Map(rows.map((r) => [r.id, r]));

  const db = getDb();
  for (const row of slice) {
    const canonical = absoluteBackupArtifactPath(row);

    if (
      backupClaimsTrustedArtifact(row) &&
      !catalogSha256LooksValid(row.checksumSha256)
    ) {
      const updated = await markBackupArtifactInvalidFromReconcile(
        row,
        "Catalog missing or invalid SHA256 for a trusted backup; cannot verify artifact integrity.",
      );
      if (updated) {
        byId.set(updated.id, updated);
      }
      continue;
    }

    const probe = await probeBackupArtifactOnDisk({
      localPath: canonical,
      checksumSha256: row.checksumSha256,
      sizeBytes: row.sizeBytes,
    });
    if (probe.ok) {
      const stored = row.localPath?.trim() ?? "";
      if (!stored || path.normalize(stored) !== path.normalize(canonical)) {
        const [healed] = await db
          .update(projectBackups)
          .set({ localPath: canonical })
          .where(eq(projectBackups.id, row.id))
          .returning();
        if (healed) {
          byId.set(healed.id, healed);
        }
      }
      continue;
    }

    const updated = await markBackupArtifactInvalidFromReconcile(
      row,
      probe.artifactError,
    );
    if (updated) {
      byId.set(updated.id, updated);
    }
  }

  return rows.map((r) => byId.get(r.id) ?? r);
}

export async function createBackupForProject(input: {
  projectId: string;
  slug: string;
  hash: string;
  mode: BackupEngineMode;
  /** Move this already-written custom dump into the catalog instead of running pg_dump. */
  preparedDumpPath?: string;
  /** Caller holds `backup:create:<projectId>`. */
  lockHeld?: boolean;
}): Promise<BackupRow> {
  const lockKey = `backup:create:${input.projectId}`;
  if (!input.lockHeld) {
    await acquireBackupLock({
      lockKey,
      operation: "create",
      projectId: input.projectId,
      ttlMs: CREATE_LOCK_TTL_MS,
    });
  }
  let queuedId: string | null = null;
  try {
    const db = getDb();
    const storage = getBackupStorage();
    await storage.ensureRoots();

    const [active] = await db
      .select({ id: projectBackups.id })
      .from(projectBackups)
      .where(
        and(
          eq(projectBackups.projectId, input.projectId),
          eq(projectBackups.status, "running"),
        ),
      )
      .limit(1);
    if (active) {
      throw new Error("A backup operation is already running for this project.");
    }

    const kind =
      input.mode === "v2_shared" ? "tenant_export" : "project_db";
    const [queued] = await db
      .insert(projectBackups)
      .values({
        projectId: input.projectId,
        kind,
        localPath: "",
        status: "queued",
        offsiteStatus: "pending",
        artifactValidationStatus: "pending",
        restoreVerificationStatus: "pending",
      })
      .returning();
    if (!queued) {
      throw new Error("Failed to create backup queue row.");
    }
    queuedId = queued.id;

    const localPath = storage.localPathForBackup(input.projectId, queued.id);
    await mkdir(path.dirname(localPath), {
      recursive: true,
    });

    await db
      .update(projectBackups)
      .set({ status: "running", localPath, error: null })
      .where(eq(projectBackups.id, queued.id));

    const source = input.preparedDumpPath
      ? createReadStream(input.preparedDumpPath)
      : await openProjectDumpStream(input);
    const written = await writeHashedDump(source, localPath);
    if (input.preparedDumpPath) {
      await unlink(input.preparedDumpPath).catch(() => undefined);
    }
    await recordDumpFingerprint(localPath);
    const checksumSha256 = written.checksumSha256;

    const [completed] = await db
      .update(projectBackups)
      .set({
        status: "complete",
        sizeBytes: written.sizeBytes,
        checksumSha256,
        completedAt: new Date(),
      })
      .where(eq(projectBackups.id, queued.id))
      .returning();
    if (!completed) {
      throw new Error("Backup row missing after completion.");
    }

    return await replicateBackupOffsiteIfEligible(completed, input.hash);
  } catch (err: unknown) {
    const db = getDb();
    if (queuedId) {
      const message = err instanceof Error ? err.message : String(err);
      await db
        .update(projectBackups)
        .set(failedBackupCatalogPatch(message))
        .where(eq(projectBackups.id, queuedId));
    }
    throw err;
  } finally {
    if (!input.lockHeld) {
      await releaseBackupLock(lockKey);
    }
  }
}

async function openProjectDumpStream(input: {
  projectId: string;
  slug: string;
  hash: string;
  mode: BackupEngineMode;
}) {
  if (input.mode === "v2_shared") {
    return getV2SharedTenantBackupStream({ projectId: input.projectId });
  }
  return getProjectManager().getProjectCustomBackupStream(input.slug, input.hash);
}

async function writeHashedDump(
  source: NodeJS.ReadableStream,
  destPath: string,
): Promise<{ sizeBytes: number; checksumSha256: string }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const sink = createWriteStream(destPath);
  source.on("data", (chunk: Buffer | string | Uint8Array) => {
    hash.update(chunk);
    sizeBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
  });
  await pipeline(source, sink);
  return { sizeBytes, checksumSha256: hash.digest("hex") };
}

async function recordDumpFingerprint(dumpPath: string): Promise<void> {
  try {
    const fingerprint = await fingerprintCustomDumpFile(dumpPath);
    await writeFingerprintSidecar(dumpPath, fingerprint);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    logBackupScheduler(`content fingerprint skipped path=${dumpPath} error=${detail}`);
  }
}

async function fingerprintOfStoredDump(dumpPath: string): Promise<string | null> {
  const cached = await readFingerprintSidecar(dumpPath);
  if (cached) return cached;
  try {
    const fingerprint = await fingerprintCustomDumpFile(dumpPath);
    await writeFingerprintSidecar(dumpPath, fingerprint);
    return fingerprint;
  } catch {
    return null;
  }
}

async function dumpProjectToTempFile(
  project: Pick<PlatformBackupProjectRow, "id" | "slug" | "hash" | "mode">,
): Promise<string> {
  const storage = getBackupStorage();
  await storage.ensureRoots();
  const dest = path.join(
    storage.absoluteLocalRoot(),
    project.id,
    `.pending-${randomUUID()}.dump`,
  );
  await mkdir(path.dirname(dest), { recursive: true });
  try {
    const source = await openProjectDumpStream({
      projectId: project.id,
      slug: project.slug,
      hash: project.hash,
      mode: project.mode,
    });
    await writeHashedDump(source, dest);
    return dest;
  } catch (err: unknown) {
    await unlink(dest).catch(() => undefined);
    throw err;
  }
}

async function resolveOffsiteObjectKey(
  backup: BackupRow,
  projectHash: string,
): Promise<string> {
  const offsiteConfig = parseOffsiteStorageConfig();
  if (offsiteConfig) {
    return buildOffsiteObjectKey({
      prefix: offsiteConfig.prefix,
      kind: backup.kind as BackupKind,
      projectHash,
      tenantId: backup.projectId,
      backupId: backup.id,
    });
  }
  return `${backup.projectId}/${backup.id}.dump`;
}

async function loadBackupRow(backupId: string): Promise<BackupRow | null> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(projectBackups)
    .where(eq(projectBackups.id, backupId))
    .limit(1);
  return row ?? null;
}

/**
 * Upload a complete local backup artifact to offsite storage when configured.
 * Updates catalog offsite_* columns; does not affect restore verification.
 */
export async function replicateBackupOffsite(
  backupId: string,
  projectHash?: string,
): Promise<void> {
  const backup = await loadBackupRow(backupId);
  if (!backup) return;
  if (backup.status !== "complete") return;
  if (backup.offsiteStatus === "complete") return;

  let hash = projectHash?.trim();
  if (!hash) {
    const db = getDb();
    const [project] = await db
      .select({ hash: projects.hash })
      .from(projects)
      .where(eq(projects.id, backup.projectId))
      .limit(1);
    hash = project?.hash;
  }
  if (!hash) {
    throw new Error("Project hash required for offsite replication.");
  }

  const db = getDb();
  const storage = getBackupStorage();
  const offsiteKey = await resolveOffsiteObjectKey(backup, hash);

  await db
    .update(projectBackups)
    .set({ offsiteStatus: "running", offsiteError: null, offsiteKey })
    .where(eq(projectBackups.id, backup.id));

  const upload = await storage.uploadOffsite(
    absoluteBackupArtifactPath(backup),
    offsiteKey,
    backup.checksumSha256,
  );

  const contentSha256 =
    catalogSha256LooksValid(backup.checksumSha256) ? backup.checksumSha256!.trim().toLowerCase() : null;

  await db
    .update(projectBackups)
    .set({
      offsiteStatus: "complete",
      offsiteProvider: upload.provider,
      offsiteBucket: upload.bucket,
      offsiteCompletedAt: new Date(),
      offsiteSizeBytes: upload.sizeBytes,
      offsiteEtag: upload.etag ?? null,
      offsiteContentSha256: contentSha256,
      offsiteError: null,
    })
    .where(eq(projectBackups.id, backup.id));
  logBackupScheduler(
    `offsite replication complete backupId=${backup.id} provider=${upload.provider} bytes=${String(upload.sizeBytes)}`,
  );
}

/**
 * Attempt immediate offsite replication after local backup creation.
 * Non-strict: failures are recorded on the row; local backup remains complete.
 * Strict (FLUX_R2_BACKUPS_STRICT): rethrows after marking offsite failed.
 */
async function replicateBackupOffsiteIfEligible(
  backup: BackupRow,
  projectHash: string,
): Promise<BackupRow> {
  try {
    await replicateBackupOffsite(backup.id, projectHash);
  } catch (err: unknown) {
    const db = getDb();
    const message = err instanceof Error ? err.message : String(err);
    const strict = isR2OffsiteStrict();
    await db
      .update(projectBackups)
      .set({
        offsiteStatus: "failed",
        offsiteError: message,
        ...(strict
          ? {
              artifactValidationStatus: "skipped" as const,
              artifactValidationError: BACKUP_OFFSITE_FAILED_SKIP_REASON,
              restoreVerificationStatus: "skipped" as const,
              restoreVerificationError: BACKUP_OFFSITE_FAILED_SKIP_REASON,
            }
          : {}),
      })
      .where(eq(projectBackups.id, backup.id));
    if (strict) {
      throw new Error(`Offsite replication failed (strict mode): ${message}`);
    }
    logBackupSchedulerError(`offsite replication failed backupId=${backup.id}`, err);
  }
  const refreshed = await loadBackupRow(backup.id);
  return refreshed ?? backup;
}

export async function runBackupArtifactValidation(backupId: string): Promise<void> {
  const db = getDb();
  const [backup] = await db
    .select()
    .from(projectBackups)
    .where(eq(projectBackups.id, backupId))
    .limit(1);
  if (!backup) return;
  if (backup.status !== "complete") return;
  await db
    .update(projectBackups)
    .set({ artifactValidationStatus: "pending", artifactValidationError: null })
    .where(eq(projectBackups.id, backup.id));
  const artifactPath = absoluteBackupArtifactPath(backup);
  const fs = await stat(artifactPath);
  if (!fs.isFile() || fs.size <= 0) {
    throw new Error("Backup artifact is missing or empty.");
  }
  await db
    .update(projectBackups)
    .set({
      artifactValidationStatus: "artifact_valid",
      artifactValidationAt: new Date(),
      localPath: artifactPath,
    })
    .where(eq(projectBackups.id, backup.id));
}

async function runDocker(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("docker", args, {
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.toString().trim();
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer };
    const code = e?.code != null ? String(e.code) : "unknown";
    const stderr = e.stderr?.toString?.().trim() ?? "";
    const stderrTail = stderr ? `: ${stderr.slice(0, 800)}` : "";
    if (code === "ENOENT") {
      throw new Error(
        "docker CLI not found on the control plane (ENOENT). Install `docker-cli` in the flux-web image; restore verification runs `docker run` / `pg_restore`.",
      );
    }
    throw new Error(`docker command failed (exit ${code})${stderrTail}`);
  }
}

/**
 * Throwaway restore-verify container.
 *
 * Official Postgres images (default `postgres:17-alpine`) declare
 * `VOLUME /var/lib/postgresql/data`, so `docker run` with no mount there
 * creates an anonymous volume. Both cleanup paths force-remove the container.
 * `docker rm -f` does not delete that volume, and the force-remove also skips
 * `--rm`'s volume cleanup. `-v` removes anonymous volumes only.
 *
 * PGDATA stays on the volume. A `--tmpfs` mount would hold the full restore
 * plus WAL in RAM (Docker's default tmpfs cap is half of host memory) and can
 * fail a restore that fits on disk, on the same host as the live database.
 */
export function backupVerifyDockerRunArgs(input: {
  containerName: string;
  password: string;
  image: string;
}): string[] {
  return [
    "run",
    "--rm",
    "--name",
    input.containerName,
    "-d",
    "-e",
    `POSTGRES_PASSWORD=${input.password}`,
    input.image,
  ];
}

export function backupVerifyDockerRmArgs(containerName: string): string[] {
  return ["rm", "-f", "-v", containerName];
}

/**
 * Stream a pg_dump custom-format file into `pg_restore` inside the container.
 * Avoids bind-mounting `backup.localPath`: that path lives in flux-web's filesystem, but
 * `docker run -v` sources are resolved on the Docker **host**, so the mount often becomes an empty directory.
 */
async function pipeBackupFileToPgRestoreInContainer(
  containerName: string,
  password: string,
  backupFilePath: string,
): Promise<void> {
  const child = spawn(
    "docker",
    [
      "exec",
      "-i",
      "-e",
      `PGPASSWORD=${password}`,
      containerName,
      "pg_restore",
      "-h",
      "127.0.0.1",
      "-U",
      "postgres",
      "-d",
      "postgres",
      ...BACKUP_VERIFY_PG_RESTORE_ARGS,
      // PG16+: stdin is used when no FILE is given. A literal "-" is a path, not stdin (see pg_restore --help).
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  const stderrChunks: Buffer[] = [];
  child.stderr?.on("data", (c: Buffer) => {
    stderrChunks.push(c);
  });

  const closeCode = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });

  if (!child.stdin) {
    throw new Error("pg_restore pipe: missing stdin on docker exec.");
  }

  const src = createReadStream(backupFilePath);
  await pipeline(src, child.stdin);
  const code = await closeCode;
  const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
  const reason = pgRestoreRejectedReason(code, stderr);
  if (reason) throw new Error(reason);
}

/** Host `pg_restore --list` — dump TOC is the source of truth for empty-tenant matching. */
async function readBackupDumpToc(artifactPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("pg_restore", ["--list", artifactPath], {
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.toString();
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer };
    const stderr = e.stderr?.toString?.().trim() ?? "";
    if (e.code === "ENOENT") {
      throw new Error(
        "pg_restore not found on the control plane (ENOENT). Install postgresql-client in the flux-web image to list dump TOC.",
      );
    }
    throw new Error(
      stderr.length > 0
        ? `Failed to list dump TOC: ${stderr.slice(0, 800)}`
        : "Failed to list dump TOC (pg_restore --list).",
    );
  }
}

/**
 * Wait until disposable verify Postgres accepts queries.
 * `pg_isready` alone is insufficient: during the official image init handoff it can
 * report "accepting connections" while the Unix socket is not yet usable for `psql`.
 */
async function waitForPgReady(
  containerName: string,
  password: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const out = await runDocker([
        "exec",
        "-e",
        `PGPASSWORD=${password}`,
        containerName,
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        "postgres",
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-tAc",
        "SELECT 1",
      ]);
      if (out.trim() === "1") {
        return;
      }
    } catch {
      // keep polling
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Timed out waiting for disposable Postgres to become ready.");
}

export async function verifyBackupRestore(
  backupId: string,
  options?: { refreshVerified?: boolean },
): Promise<void> {
  const db = getDb();
  const [backup] = await db
    .select()
    .from(projectBackups)
    .where(eq(projectBackups.id, backupId))
    .limit(1);
  if (!backup) throw new Error("Backup not found.");
  const lockKey = `backup:verify:${backupId}`;
  await acquireBackupLock({
    lockKey,
    operation: "verify",
    projectId: backup.projectId,
    backupId,
    ttlMs: VERIFY_LOCK_TTL_MS,
  });
  try {
    if (backup.status !== "complete") {
      throw new Error("Backup must be complete before restore verification.");
    }
    const artifactPath = absoluteBackupArtifactPath(backup);
    const fs = await stat(artifactPath);
    if (!fs.isFile() || fs.size <= 0) {
      throw new Error("Backup file does not exist or is empty.");
    }
    const refreshVerified = options?.refreshVerified === true;
    const alreadyVerified = backup.restoreVerificationStatus === "restore_verified";
    if (alreadyVerified && !refreshVerified) {
      if (backup.artifactValidationStatus !== "artifact_valid") {
        await db
          .update(projectBackups)
          .set({
            artifactValidationStatus: "artifact_valid",
            artifactValidationAt: new Date(),
            artifactValidationError: null,
          })
          .where(eq(projectBackups.id, backup.id));
      }
      return;
    }

    const verifyPassword = randomUUID().replace(/-/g, "");
    const verifyName = `flux-backup-verify-${backup.id.slice(0, 12)}`;
    // pg_restore must be >= pg_dump major. flux-web bundles postgresql17-client (writes
    // custom-format 1.16 for v2_shared dumps), and v1 in-container pg_dump from postgres:16.2
    // writes 1.15. PG 17 reads both; 16 cannot read 1.16 ("unsupported version (1.16)").
    const image = process.env.FLUX_BACKUP_VERIFY_POSTGRES_IMAGE?.trim() || "postgres:17-alpine";

    if (!alreadyVerified) {
      await db
        .update(projectBackups)
        .set({
          restoreVerificationStatus: "pending",
          restoreVerificationError: null,
        })
        .where(eq(projectBackups.id, backup.id));
    }

    let created = false;
    try {
      try {
        await runDocker(backupVerifyDockerRmArgs(verifyName));
      } catch {
        // best-effort pre-cleanup
      }
      await runDocker(
        backupVerifyDockerRunArgs({
          containerName: verifyName,
          password: verifyPassword,
          image,
        }),
      );
      created = true;
      await waitForPgReady(verifyName, verifyPassword, 30_000);

      const schemaSql = await readCustomDumpSchemaSql(artifactPath);
      const preRestoreSql = buildBackupVerifyPreRestoreSql({
        projectId: backup.projectId,
        kind: backup.kind as "project_db" | "tenant_export",
        schemaSql,
      });

      // Archives name tenant roles in policies (and in OWNER TO, which verify
      // suppresses with --no-owner). Stub them NOLOGIN / no BYPASSRLS before
      // pg_restore. `docker rm` below drops the disposable database and those stubs.
      await runDocker([
        "exec",
        "-e",
        `PGPASSWORD=${verifyPassword}`,
        verifyName,
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        "postgres",
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        preRestoreSql,
      ]);

      await pipeBackupFileToPgRestoreInContainer(
        verifyName,
        verifyPassword,
        artifactPath,
      );
      const tableCountRaw = await runDocker([
        "exec",
        "-e",
        `PGPASSWORD=${verifyPassword}`,
        verifyName,
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        "postgres",
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-t",
        "-A",
        "-c",
        RESTORE_VERIFY_TABLE_COUNT_SQL,
      ]);
      const tableCount = Number.parseInt(tableCountRaw.trim(), 10);
      const kind = backup.kind as RestoreVerifyBackupKind;
      const expectedTenantSchema =
        kind === "tenant_export"
          ? defaultTenantApiSchemaFromProjectId(backup.projectId)
          : null;

      let restoredSchemas: string[] = [];
      let toc: RestoreVerifyToc | null = null;
      if (!Number.isFinite(tableCount) || tableCount <= 0) {
        const schemaListRaw = await runDocker([
          "exec",
          "-e",
          `PGPASSWORD=${verifyPassword}`,
          verifyName,
          "psql",
          "-h",
          "127.0.0.1",
          "-U",
          "postgres",
          "-d",
          "postgres",
          "-v",
          "ON_ERROR_STOP=1",
          "-t",
          "-A",
          "-c",
          RESTORE_VERIFY_SCHEMA_LIST_SQL,
        ]);
        restoredSchemas = parseRestoredSchemaList(schemaListRaw);
        toc = parsePgRestoreList(await readBackupDumpToc(artifactPath));
      }

      const outcome = classifyRestoreVerification({
        kind,
        tableCount: Number.isFinite(tableCount) ? tableCount : Number.NaN,
        restoredSchemas,
        expectedTenantSchema,
        toc,
      });
      if (!outcome.ok) {
        throw new Error(outcome.error);
      }
      if (outcome.classification === "restorable_empty_tenant") {
        console.log(
          `[flux] backup verify: restorable_empty_tenant ${backup.id} schema ${expectedTenantSchema ?? "?"}`,
        );
      }
      await db
        .update(projectBackups)
        .set(restoreVerifiedCatalogPatch())
        .where(eq(projectBackups.id, backup.id));
    } catch (err: unknown) {
      // A failed refresh keeps the previous restore_verified row. The caller
      // stores the fresh dump beside it. Clearing the flag here would drop
      // the only verified backup before that dump exists.
      if (!alreadyVerified) {
        await db
          .update(projectBackups)
          .set({
            restoreVerificationStatus: "restore_failed",
            restoreVerificationError: err instanceof Error ? err.message : String(err),
          })
          .where(eq(projectBackups.id, backup.id));
      }
      throw err;
    } finally {
      if (created) {
        try {
          await runDocker(backupVerifyDockerRmArgs(verifyName));
        } catch {
          // Container may already be removed; ignore cleanup failures.
        }
      }
    }
  } finally {
    await releaseBackupLock(lockKey);
  }
}

export async function streamBackupFile(backupId: string): Promise<{
  backup: BackupRow;
  stream: ReturnType<typeof createReadStream>;
}> {
  const db = getDb();
  const [backup] = await db
    .select()
    .from(projectBackups)
    .where(eq(projectBackups.id, backupId))
    .limit(1);
  if (!backup) {
    throw new Error("Backup not found.");
  }
  if (backup.status !== "complete") {
    throw new Error("Backup is not ready for download.");
  }
  const artifactPath = absoluteBackupArtifactPath(backup);
  return { backup, stream: createReadStream(artifactPath) };
}

export async function latestRestoreVerifiedBackup(
  projectId: string,
): Promise<BackupRow | null> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(projectBackups)
    .where(
      and(
        eq(projectBackups.projectId, projectId),
        eq(projectBackups.status, "complete"),
        eq(projectBackups.restoreVerificationStatus, "restore_verified"),
      ),
    )
    .orderBy(desc(projectBackups.restoreVerificationAt))
    .limit(1);
  return row ?? null;
}

export type PlatformBackupProjectRow = {
  id: string;
  slug: string;
  hash: string;
  userId: string;
  mode: BackupEngineMode;
  backupIntervalDays: number | null;
  backupRetentionCount: number | null;
  backupRetentionDays: number | null;
};

export async function getProjectBackupFreshness(
  project: PlatformBackupProjectRow,
): Promise<{
  effectivePolicy: EffectiveBackupPolicy;
  freshness: BackupFreshnessClassification;
}> {
  const db = getDb();
  const effectivePolicy = effectivePolicyForProjectRow(project);
  const verified = await latestRestoreVerifiedBackup(project.id);
  const [anyRow] = await db
    .select({ id: projectBackups.id })
    .from(projectBackups)
    .where(eq(projectBackups.projectId, project.id))
    .limit(1);
  const freshness = classifyProjectBackupFreshness({
    latestRestoreVerifiedAt: verified?.restoreVerificationAt ?? null,
    hasAnyBackups: Boolean(anyRow),
    effectivePolicy,
  });
  return { effectivePolicy, freshness };
}

export async function projectsDueForPlatformBackup(): Promise<
  PlatformBackupProjectRow[]
> {
  const db = getDb();
  const policy = getPlatformBackupPolicy();
  const rows = await db
    .select({
      id: projects.id,
      slug: projects.slug,
      hash: projects.hash,
      userId: projects.userId,
      mode: projects.mode,
      lifecycleState: projects.lifecycleState,
      backupIntervalDays: projects.backupIntervalDays,
      backupRetentionCount: projects.backupRetentionCount,
      backupRetentionDays: projects.backupRetentionDays,
    })
    .from(projects);

  const due: PlatformBackupProjectRow[] = [];
  for (const row of rows) {
    if (
      isSchedulerExcludedProject({ slug: row.slug, userId: row.userId })
    ) {
      continue;
    }
    if (row.lifecycleState === "archived") {
      continue;
    }
    const mode = row.mode as BackupEngineMode;
    const effectivePolicy = effectivePolicyForProjectRow(row);
    const verified = await latestRestoreVerifiedBackup(row.id);
    const [anyRow] = await db
      .select({ id: projectBackups.id })
      .from(projectBackups)
      .where(eq(projectBackups.projectId, row.id))
      .limit(1);
    const freshness = classifyProjectBackupFreshness({
      latestRestoreVerifiedAt: verified?.restoreVerificationAt ?? null,
      hasAnyBackups: Boolean(anyRow),
      effectivePolicy,
    });
    if (!freshness.platformBackupCompliant) {
      due.push({
        id: row.id,
        slug: row.slug,
        hash: row.hash,
        userId: row.userId,
        mode,
        backupIntervalDays: row.backupIntervalDays,
        backupRetentionCount: row.backupRetentionCount,
        backupRetentionDays: row.backupRetentionDays,
      });
    }
  }

  due.sort((a, b) => a.slug.localeCompare(b.slug));
  return due;
}

export type PlatformBackupPipelineResult = {
  outcome:
    | "skipped-unchanged-reverified"
    | "forced-fresh"
    | "changed-stored"
    | "stored-no-baseline";
  backupId: string;
};

export type PlatformBackupPipelineDeps = {
  dumpToTemp: (project: PlatformBackupProjectRow) => Promise<string>;
  latestVerified: (
    projectId: string,
  ) => Promise<Pick<BackupRow, "id" | "createdAt" | "projectId"> | null>;
  fingerprintNewDump: (path: string) => Promise<string | null>;
  fingerprintStoredBackup: (
    row: Pick<BackupRow, "id" | "projectId">,
  ) => Promise<string | null>;
  retentionDays: (project: PlatformBackupProjectRow) => number;
  now: () => Date;
  reverify: (backupId: string) => Promise<void>;
  storeDump: (
    project: PlatformBackupProjectRow,
    sourcePath: string,
  ) => Promise<Pick<BackupRow, "id" | "sizeBytes" | "offsiteStatus">>;
  validate: (backupId: string) => Promise<void>;
  verify: (backupId: string) => Promise<void>;
  sweep: (project: PlatformBackupProjectRow) => Promise<number>;
  discard: (path: string) => Promise<void>;
  /** Release the create lock if this pipeline acquired one. */
  release?: () => Promise<void>;
  log: (message: string) => void;
};

function productionPlatformBackupPipelineDeps(
  projectId: string,
): PlatformBackupPipelineDeps {
  const lockKey = `backup:create:${projectId}`;
  let held = false;
  const acquire = async () => {
    if (held) return;
    await acquireBackupLock({
      lockKey,
      operation: "create",
      projectId,
      ttlMs: CREATE_LOCK_TTL_MS,
    });
    held = true;
  };
  const release = async () => {
    if (!held) return;
    held = false;
    await releaseBackupLock(lockKey);
  };
  return {
    dumpToTemp: async (project) => {
      await acquire();
      try {
        return await dumpProjectToTempFile(project);
      } catch (err: unknown) {
        await release();
        throw err;
      }
    },
    latestVerified: latestRestoreVerifiedBackup,
    fingerprintNewDump: async (dumpPath) => {
      try {
        return await fingerprintCustomDumpFile(dumpPath);
      } catch {
        return null;
      }
    },
    fingerprintStoredBackup: async (row) =>
      fingerprintOfStoredDump(absoluteBackupArtifactPath(row)),
    retentionDays: (project) => effectivePolicyForProjectRow(project).retentionDays,
    now: () => new Date(),
    reverify: async (backupId) => {
      await release();
      await verifyBackupRestore(backupId, { refreshVerified: true });
    },
    storeDump: async (project, sourcePath) => {
      await acquire();
      try {
        return await createBackupForProject({
          projectId: project.id,
          slug: project.slug,
          hash: project.hash,
          mode: project.mode,
          preparedDumpPath: sourcePath,
          lockHeld: true,
        });
      } catch (err: unknown) {
        await release();
        throw err;
      }
    },
    validate: runBackupArtifactValidation,
    verify: async (backupId) => {
      await release();
      await verifyBackupRestore(backupId);
    },
    sweep: sweepProjectBackupRetention,
    discard: async (dumpPath) => {
      await unlink(dumpPath).catch(() => undefined);
    },
    release,
    log: logBackupScheduler,
  };
}

export async function runPlatformBackupPipeline(
  project: PlatformBackupProjectRow,
  deps?: PlatformBackupPipelineDeps,
): Promise<PlatformBackupPipelineResult> {
  return executePlatformBackupPipeline(
    project,
    deps ?? productionPlatformBackupPipelineDeps(project.id),
  );
}

async function executePlatformBackupPipeline(
  project: PlatformBackupProjectRow,
  deps: PlatformBackupPipelineDeps,
): Promise<PlatformBackupPipelineResult> {
  const label = `${project.slug}:${project.hash} (${project.mode})`;
  deps.log(`pipeline start ${label}`);
  const tempPath = await deps.dumpToTemp(project);
  let consumed = false;
  try {
    const latest = await deps.latestVerified(project.id);
    const decision = decideScheduledBackupDisposition({
      latestBackupId: latest?.id ?? null,
      latestCreatedAt: latest?.createdAt ?? null,
      latestFingerprint: latest ? await deps.fingerprintStoredBackup(latest) : null,
      newFingerprint: await deps.fingerprintNewDump(tempPath),
      retentionDays: deps.retentionDays(project),
      now: deps.now(),
    });

    if (decision.action === "reverify") {
      try {
        await deps.reverify(decision.backupId);
        consumed = true;
        await deps.discard(tempPath);
        deps.log(
          `skipped-unchanged-reverified ${label} backupId=${decision.backupId}`,
        );
        await logRetention(deps, project, label);
        deps.log(`pipeline complete ${label} backupId=${decision.backupId}`);
        return {
          outcome: "skipped-unchanged-reverified",
          backupId: decision.backupId,
        };
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        deps.log(
          `unchanged reverify failed; storing fresh dump ${label} backupId=${decision.backupId} error=${detail}`,
        );
      }
    }

    const backup = await deps.storeDump(project, tempPath);
    consumed = true;
    logStoredDump(deps, label, backup.id, decision);
    deps.log(
      `pipeline create complete ${label} backupId=${backup.id} sizeBytes=${String(backup.sizeBytes ?? 0)} offsite=${backup.offsiteStatus}`,
    );
    await deps.validate(backup.id);
    deps.log(`pipeline artifact validated ${label} backupId=${backup.id}`);
    await deps.verify(backup.id);
    deps.log(`pipeline restore verified ${label} backupId=${backup.id}`);
    await logRetention(deps, project, label);
    deps.log(`pipeline complete ${label} backupId=${backup.id}`);
    return {
      outcome: storedOutcome(decision),
      backupId: backup.id,
    };
  } finally {
    if (!consumed) {
      await deps.discard(tempPath);
    }
    await deps.release?.();
  }
}

function storedOutcome(
  decision: ScheduledBackupDisposition,
): PlatformBackupPipelineResult["outcome"] {
  if (decision.action === "reverify") return "changed-stored";
  if (decision.reason === "forced-fresh") return "forced-fresh";
  if (decision.reason === "no-baseline") return "stored-no-baseline";
  return "changed-stored";
}

function logStoredDump(
  deps: PlatformBackupPipelineDeps,
  label: string,
  backupId: string,
  decision: ScheduledBackupDisposition,
): void {
  if (decision.action === "store" && decision.reason === "forced-fresh") {
    deps.log(`forced-fresh ${label} backupId=${backupId}`);
    return;
  }
  if (decision.action === "store" && decision.reason === "no-baseline") return;
  deps.log(`changed-stored ${label} backupId=${backupId}`);
}

async function logRetention(
  deps: PlatformBackupPipelineDeps,
  project: PlatformBackupProjectRow,
  label: string,
): Promise<void> {
  const retentionDeleted = await deps.sweep(project);
  if (retentionDeleted > 0) {
    deps.log(
      `pipeline retention ${label} deleted ${String(retentionDeleted)} backup row(s) (local + offsite)`,
    );
  }
}

/**
 * Remove local dump + offsite replica for a catalog row (best-effort).
 * Missing files/objects are non-fatal. Catalog delete is the caller's job.
 */
export async function purgeBackupArtifacts(
  row: Pick<BackupRow, "id" | "projectId" | "offsiteKey">,
  storage: BackupStorage = getBackupStorage(),
): Promise<void> {
  const artifactPath = storage.localPathForBackup(row.projectId, row.id);
  try {
    await unlink(artifactPath);
  } catch {
    // missing local file is ok
  }
  try {
    await unlink(fingerprintSidecarPath(artifactPath));
  } catch {
    // missing sidecar is ok
  }

  const offsiteKey = row.offsiteKey?.trim();
  if (!offsiteKey) return;

  try {
    await storage.deleteOffsite(offsiteKey);
  } catch (err: unknown) {
    if (isMissingOffsiteObjectError(err)) {
      logBackupScheduler(`offsite object already absent backupId=${row.id}`);
      return;
    }
    logBackupSchedulerError(`offsite delete failed backupId=${row.id}`, err);
  }
}

export type SweepProjectBackupRetentionDeps = {
  listRows?: () => Promise<readonly BackupRow[]>;
  deleteCatalogRow?: (backupId: string) => Promise<void>;
  storage?: BackupStorage;
};

export async function sweepProjectBackupRetention(
  project: Pick<
    PlatformBackupProjectRow,
    | "id"
    | "backupIntervalDays"
    | "backupRetentionCount"
    | "backupRetentionDays"
  >,
  deps: SweepProjectBackupRetentionDeps = {},
): Promise<number> {
  const effectivePolicy = effectivePolicyForProjectRow(project);
  const storage = deps.storage ?? getBackupStorage();
  const rows = deps.listRows
    ? [...(await deps.listRows())]
    : await getDb()
        .select()
        .from(projectBackups)
        .where(eq(projectBackups.projectId, project.id))
        .orderBy(desc(projectBackups.createdAt));

  const deleteIds = [
    ...new Set([
      ...selectRestoreVerifiedBackupsForRetention({
        rows,
        retentionCount: effectivePolicy.retentionCount,
        retentionDays: effectivePolicy.retentionDays,
      }),
      ...selectFailedBackupsWithNewerRestoreVerified({ rows }),
    ]),
  ];

  const deleteCatalogRow =
    deps.deleteCatalogRow ??
    (async (backupId: string) => {
      await getDb().delete(projectBackups).where(eq(projectBackups.id, backupId));
    });

  let deleted = 0;
  for (const backupId of deleteIds) {
    const row = rows.find((r) => r.id === backupId);
    if (!row) continue;
    await purgeBackupArtifacts(row, storage);
    await deleteCatalogRow(backupId);
    deleted += 1;
  }
  return deleted;
}

export type RetentionSweepProject = Pick<
  PlatformBackupProjectRow,
  | "id"
  | "slug"
  | "userId"
  | "backupIntervalDays"
  | "backupRetentionCount"
  | "backupRetentionDays"
>;

export type SweepRetentionBatchDeps = {
  /** Catalog read. Production loads every project, ordered by id. */
  listProjects?: () => Promise<readonly RetentionSweepProject[]>;
  sweepProject?: (project: RetentionSweepProject) => Promise<number>;
};

async function listProjectsForRetentionSweep(): Promise<RetentionSweepProject[]> {
  return getDb()
    .select({
      id: projects.id,
      slug: projects.slug,
      userId: projects.userId,
      backupIntervalDays: projects.backupIntervalDays,
      backupRetentionCount: projects.backupRetentionCount,
      backupRetentionDays: projects.backupRetentionDays,
    })
    .from(projects)
    .orderBy(asc(projects.id));
}

/**
 * Hourly retention pass. Every non-excluded project is swept, in project-id order.
 * A cap on an unordered catalog read left later projects uncleaned until their own
 * backup pipeline, so eligible `failed` and `restore_failed` rows sat around.
 */
export async function sweepRetentionBatch(
  deps: SweepRetentionBatchDeps = {},
): Promise<number> {
  const listed = [...(deps.listProjects
    ? await deps.listProjects()
    : await listProjectsForRetentionSweep())];
  listed.sort((a, b) => a.id.localeCompare(b.id));

  const sweepProject = deps.sweepProject ?? sweepProjectBackupRetention;
  let total = 0;
  for (const row of listed) {
    if (isSchedulerExcludedProject({ slug: row.slug, userId: row.userId })) {
      continue;
    }
    total += await sweepProject(row);
  }
  return total;
}

export async function latestBackupForProject(projectId: string): Promise<BackupRow | null> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(projectBackups)
    .where(eq(projectBackups.projectId, projectId))
    .orderBy(desc(projectBackups.createdAt))
    .limit(1);
  return row ?? null;
}

export { getPlatformBackupPolicy, effectivePolicyForProjectRow };
