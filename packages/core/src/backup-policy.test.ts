import test from "node:test";
import assert from "node:assert/strict";
import {
  backupFreshnessTierLabel,
  classifyBackupFreshness,
  isPlatformBackupFreshnessSchedulerExcluded,
  parsePlatformBackupPolicy,
  resolveEffectiveBackupPolicy,
  resolvePlatformBackupSchedulerBatchSize,
  decideScheduledBackupDisposition,
  selectFailedBackupsWithNewerRestoreVerified,
  selectRestoreVerifiedBackupsForRetention,
} from "./backup-policy.ts";

test("parsePlatformBackupPolicy defaults", () => {
  const p = parsePlatformBackupPolicy({});
  assert.equal(p.intervalDays, 7);
  assert.equal(p.retentionCount, 4);
  assert.equal(p.retentionDays, 30);
  assert.equal(p.maxPipelinesPerTick, 1);
  assert.equal(p.bootstrapMaxPipelinesOnFirstRun, 10);
  assert.ok(p.excludeSlugs.has("static"));
});

test("resolveEffectiveBackupPolicy floors user prefs", () => {
  const platform = parsePlatformBackupPolicy({
    FLUX_MIN_BACKUP_INTERVAL_DAYS: "7",
    FLUX_MIN_BACKUP_RETENTION_COUNT: "4",
    FLUX_MIN_BACKUP_RETENTION_DAYS: "30",
  });
  const eff = resolveEffectiveBackupPolicy(platform, {
    intervalDays: 3,
    retentionCount: 2,
    retentionDays: 14,
  });
  assert.equal(eff.intervalDays, 7);
  assert.equal(eff.retentionCount, 4);
  assert.equal(eff.retentionDays, 30);
});

test("resolveEffectiveBackupPolicy allows increases", () => {
  const platform = parsePlatformBackupPolicy({});
  const eff = resolveEffectiveBackupPolicy(platform, {
    intervalDays: 14,
    retentionCount: 8,
    retentionDays: 90,
  });
  assert.equal(eff.intervalDays, 14);
  assert.equal(eff.retentionCount, 8);
  assert.equal(eff.retentionDays, 90);
});

test("classifyBackupFreshness fresh vs stale boundary", () => {
  const now = new Date("2026-06-20T12:00:00.000Z");
  const fresh = classifyBackupFreshness({
    hasAnyBackups: true,
    latestRestoreVerifiedAt: new Date("2026-06-15T12:00:00.000Z"),
    intervalDays: 7,
    now,
  });
  assert.equal(fresh.tier, "fresh");
  assert.equal(fresh.platformBackupCompliant, true);

  const stale = classifyBackupFreshness({
    hasAnyBackups: true,
    latestRestoreVerifiedAt: new Date("2026-06-10T12:00:00.000Z"),
    intervalDays: 7,
    now,
  });
  assert.equal(stale.tier, "stale");
  assert.equal(stale.platformBackupCompliant, false);
});

test("scheduler exclusions", () => {
  assert.equal(
    isPlatformBackupFreshnessSchedulerExcluded({
      slug: "flux-system",
      userId: "u1",
    }),
    true,
  );
  assert.equal(
    isPlatformBackupFreshnessSchedulerExcluded({
      slug: "static",
      userId: "u1",
    }),
    true,
  );
  assert.equal(
    isPlatformBackupFreshnessSchedulerExcluded({
      slug: "my-app",
      userId: "demo-user",
      excludeUserIds: new Set(["demo-user"]),
    }),
    true,
  );
  assert.equal(
    isPlatformBackupFreshnessSchedulerExcluded({
      slug: "my-app",
      userId: "u1",
    }),
    false,
  );
});

test("decideScheduledBackupDisposition re-verifies unchanged dumps inside the retention age", () => {
  const now = new Date("2026-12-15T00:00:00.000Z");
  const day = 24 * 60 * 60 * 1000;
  const fingerprint = "a".repeat(64);
  const recent = decideScheduledBackupDisposition({
    latestBackupId: "backup-1",
    latestCreatedAt: new Date(now.getTime() - 10 * day),
    latestFingerprint: fingerprint,
    newFingerprint: fingerprint,
    retentionDays: 30,
    now,
  });
  assert.deepEqual(recent, { action: "reverify", backupId: "backup-1" });

  const justInside = decideScheduledBackupDisposition({
    latestBackupId: "backup-1",
    latestCreatedAt: new Date(now.getTime() - 30 * day + 1),
    latestFingerprint: fingerprint,
    newFingerprint: fingerprint,
    retentionDays: 30,
    now,
  });
  assert.equal(justInside.action, "reverify");
});

test("decideScheduledBackupDisposition forces a fresh backup at the retention age", () => {
  const now = new Date("2026-12-15T00:00:00.000Z");
  const day = 24 * 60 * 60 * 1000;
  const fingerprint = "b".repeat(64);
  const decision = decideScheduledBackupDisposition({
    latestBackupId: "backup-1",
    latestCreatedAt: new Date(now.getTime() - 30 * day),
    latestFingerprint: fingerprint,
    newFingerprint: fingerprint,
    retentionDays: 30,
    now,
  });
  assert.deepEqual(decision, { action: "store", reason: "forced-fresh" });
});

test("decideScheduledBackupDisposition stores when content or fingerprint is missing", () => {
  const now = new Date("2026-12-15T00:00:00.000Z");
  const createdAt = new Date("2026-12-01T00:00:00.000Z");
  const changed = decideScheduledBackupDisposition({
    latestBackupId: "backup-1",
    latestCreatedAt: createdAt,
    latestFingerprint: "a".repeat(64),
    newFingerprint: "b".repeat(64),
    retentionDays: 30,
    now,
  });
  assert.deepEqual(changed, { action: "store", reason: "changed" });

  const missing = decideScheduledBackupDisposition({
    latestBackupId: "backup-1",
    latestCreatedAt: createdAt,
    latestFingerprint: null,
    newFingerprint: "b".repeat(64),
    retentionDays: 30,
    now,
  });
  assert.deepEqual(missing, { action: "store", reason: "unreadable" });

  const none = decideScheduledBackupDisposition({
    latestBackupId: null,
    latestCreatedAt: null,
    latestFingerprint: null,
    newFingerprint: "b".repeat(64),
    retentionDays: 30,
    now,
  });
  assert.deepEqual(none, { action: "store", reason: "no-baseline" });
});

test("selectRestoreVerifiedBackupsForRetention keeps verified count", () => {
  const now = new Date("2026-06-20T00:00:00.000Z");
  const mk = (id: string, daysAgo: number) => ({
    id,
    status: "complete",
    restoreVerificationStatus: "restore_verified",
    restoreVerificationAt: new Date(now.getTime() - daysAgo * 86400000),
  });
  const ids = selectRestoreVerifiedBackupsForRetention({
    rows: [mk("a", 1), mk("b", 5), mk("c", 10), mk("d", 40), mk("e", 50)],
    retentionCount: 4,
    retentionDays: 30,
    now,
  });
  assert.deepEqual(ids, ["e"]);
});

test("retention never deletes the newest verified backup, including one just re-verified", () => {
  const now = new Date("2026-12-15T00:00:00.000Z");
  const ids = selectRestoreVerifiedBackupsForRetention({
    rows: [
      {
        id: "reverified",
        status: "complete",
        restoreVerificationStatus: "restore_verified",
        restoreVerificationAt: now,
      },
      {
        id: "older-verified",
        status: "complete",
        restoreVerificationStatus: "restore_verified",
        restoreVerificationAt: new Date("2026-10-01T00:00:00.000Z"),
      },
    ],
    retentionCount: 1,
    retentionDays: 30,
    now,
  });
  assert.deepEqual(ids, ["older-verified"]);
});

test("retention keeps the only verified backup even when the keep count is zero", () => {
  const now = new Date("2026-12-15T00:00:00.000Z");
  const ids = selectRestoreVerifiedBackupsForRetention({
    rows: [
      {
        id: "only",
        status: "complete",
        restoreVerificationStatus: "restore_verified",
        restoreVerificationAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ],
    retentionCount: 0,
    retentionDays: 30,
    now,
  });
  assert.deepEqual(ids, []);
});

test("complete but unverified rows do not count toward retention floor", () => {
  const now = new Date("2026-06-20T00:00:00.000Z");
  const ids = selectRestoreVerifiedBackupsForRetention({
    rows: [
      {
        id: "unverified",
        status: "complete",
        restoreVerificationStatus: "pending",
        restoreVerificationAt: null,
      },
      {
        id: "old-verified",
        status: "complete",
        restoreVerificationStatus: "restore_verified",
        restoreVerificationAt: new Date(now.getTime() - 60 * 86400000),
      },
    ],
    retentionCount: 4,
    retentionDays: 30,
    now,
  });
  assert.deepEqual(ids, []);
});

test("failed and restore_failed rows are removable only behind a newer verified backup", () => {
  const t = (iso: string) => new Date(iso);
  const ids = selectFailedBackupsWithNewerRestoreVerified({
    rows: [
      {
        id: "old-failed",
        status: "failed",
        restoreVerificationStatus: "skipped",
        createdAt: t("2026-09-13T21:20:00.000Z"),
      },
      {
        id: "old-restore-failed",
        status: "complete",
        restoreVerificationStatus: "restore_failed",
        createdAt: t("2026-06-20T14:51:00.000Z"),
      },
      {
        id: "verified",
        status: "complete",
        restoreVerificationStatus: "restore_verified",
        createdAt: t("2026-10-04T12:00:00.000Z"),
      },
      {
        id: "newer-failed",
        status: "failed",
        restoreVerificationStatus: "skipped",
        createdAt: t("2026-10-08T12:00:00.000Z"),
      },
      {
        id: "pending",
        status: "complete",
        restoreVerificationStatus: "pending",
        createdAt: t("2026-06-01T00:00:00.000Z"),
      },
    ],
  });
  assert.deepEqual(ids, ["old-failed", "old-restore-failed"]);
});

test("failed backups stay when nothing newer is restore-verified", () => {
  const ids = selectFailedBackupsWithNewerRestoreVerified({
    rows: [
      {
        id: "only-failed",
        status: "failed",
        restoreVerificationStatus: "pending",
        createdAt: new Date("2026-09-13T21:20:00.000Z"),
      },
      {
        id: "older-verified",
        status: "complete",
        restoreVerificationStatus: "restore_verified",
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
      },
    ],
  });
  assert.deepEqual(ids, []);
});

test("backupFreshnessTierLabel uses platform minimum wording", () => {
  assert.match(backupFreshnessTierLabel("fresh"), /Platform minimum backup freshness/);
});

test("resolvePlatformBackupSchedulerBatchSize uses bootstrap cap on first run", () => {
  assert.equal(
    resolvePlatformBackupSchedulerBatchSize({
      dueCount: 25,
      maxPipelinesPerTick: 1,
      bootstrapMaxPipelinesOnFirstRun: 10,
      isFirstRun: true,
    }),
    10,
  );
  assert.equal(
    resolvePlatformBackupSchedulerBatchSize({
      dueCount: 3,
      maxPipelinesPerTick: 1,
      bootstrapMaxPipelinesOnFirstRun: 10,
      isFirstRun: true,
    }),
    3,
  );
});

test("resolvePlatformBackupSchedulerBatchSize uses normal cap after first run", () => {
  assert.equal(
    resolvePlatformBackupSchedulerBatchSize({
      dueCount: 25,
      maxPipelinesPerTick: 1,
      bootstrapMaxPipelinesOnFirstRun: 10,
      isFirstRun: false,
    }),
    1,
  );
});
