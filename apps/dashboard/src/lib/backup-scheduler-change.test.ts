import test from "node:test";
import assert from "node:assert/strict";
import { selectRestoreVerifiedBackupsForRetention } from "@flux/core/backup-policy";
import {
  restoreVerifiedCatalogPatch,
  runPlatformBackupPipeline,
  type PlatformBackupPipelineDeps,
  type PlatformBackupProjectRow,
} from "./project-backups.js";

const NOW = new Date("2026-12-15T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const TEMP = "/tmp/flux-pending.dump";
const SAME = "a".repeat(64);

const project: PlatformBackupProjectRow = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "bloom",
  hash: "abc1234",
  userId: "user-1",
  mode: "v2_shared",
  backupIntervalDays: null,
  backupRetentionCount: null,
  backupRetentionDays: null,
};

type Calls = {
  reverify: number;
  store: number;
  verify: number;
  sweep: number;
  discarded: string[];
};

function harness(overrides: Partial<PlatformBackupPipelineDeps> = {}): {
  deps: PlatformBackupPipelineDeps;
  logs: string[];
  calls: Calls;
} {
  const logs: string[] = [];
  const calls: Calls = { reverify: 0, store: 0, verify: 0, sweep: 0, discarded: [] };
  const deps: PlatformBackupPipelineDeps = {
    dumpToTemp: async () => TEMP,
    latestVerified: async () => ({
      id: "backup-old",
      projectId: project.id,
      createdAt: new Date(NOW.getTime() - 10 * DAY),
    }),
    fingerprintNewDump: async () => SAME,
    fingerprintStoredBackup: async () => SAME,
    retentionDays: () => 30,
    now: () => NOW,
    reverify: async () => {
      calls.reverify += 1;
    },
    storeDump: async () => {
      calls.store += 1;
      return { id: "backup-new", sizeBytes: 20, offsiteStatus: "pending" };
    },
    validate: async () => undefined,
    verify: async () => {
      calls.verify += 1;
    },
    sweep: async () => {
      calls.sweep += 1;
      return 0;
    },
    discard: async (dumpPath) => {
      calls.discarded.push(dumpPath);
    },
    log: (message) => {
      logs.push(message);
    },
    ...overrides,
  };
  return { deps, logs, calls };
}

test("reverify success patch refreshes the verified timestamp", () => {
  const patch = restoreVerifiedCatalogPatch(NOW);
  assert.equal(patch.restoreVerificationStatus, "restore_verified");
  assert.equal(patch.restoreVerificationAt.toISOString(), NOW.toISOString());
  assert.equal(patch.restoreVerificationError, null);
  assert.equal(patch.artifactValidationStatus, "artifact_valid");
});

test("unchanged recent dump is discarded and the existing backup is re-verified", async () => {
  const { deps, logs, calls } = harness({
    sweep: async () => {
      calls.sweep += 1;
      const deleted = selectRestoreVerifiedBackupsForRetention({
        rows: [
          {
            id: "backup-old",
            status: "complete",
            restoreVerificationStatus: "restore_verified",
            restoreVerificationAt: NOW,
          },
          {
            id: "ancient",
            status: "complete",
            restoreVerificationStatus: "restore_verified",
            restoreVerificationAt: new Date(NOW.getTime() - 40 * DAY),
          },
        ],
        retentionCount: 1,
        retentionDays: 30,
        now: NOW,
      });
      assert.deepEqual(deleted, ["ancient"]);
      return deleted.length;
    },
  });

  const result = await runPlatformBackupPipeline(project, deps);
  assert.deepEqual(result, {
    outcome: "skipped-unchanged-reverified",
    backupId: "backup-old",
  });
  assert.equal(calls.reverify, 1);
  assert.equal(calls.store, 0);
  assert.equal(calls.verify, 0);
  assert.equal(calls.sweep, 1);
  assert.deepEqual(calls.discarded, [TEMP]);
  assert.ok(logs.some((line) => line.startsWith("skipped-unchanged-reverified ")));
  assert.equal(logs.some((line) => line.startsWith("changed-stored ")), false);
  assert.equal(logs.some((line) => line.startsWith("forced-fresh ")), false);
});

test("unchanged dump at 30 days is stored as a fresh backup", async () => {
  const { deps, logs, calls } = harness({
    latestVerified: async () => ({
      id: "backup-old",
      projectId: project.id,
      createdAt: new Date(NOW.getTime() - 30 * DAY),
    }),
  });
  const result = await runPlatformBackupPipeline(project, deps);
  assert.equal(result.outcome, "forced-fresh");
  assert.equal(result.backupId, "backup-new");
  assert.equal(calls.store, 1);
  assert.equal(calls.reverify, 0);
  assert.equal(calls.verify, 1);
  assert.deepEqual(calls.discarded, []);
  assert.ok(logs.some((line) => line.startsWith("forced-fresh ")));
});

test("changed dump is stored", async () => {
  const { deps, logs, calls } = harness({
    fingerprintNewDump: async () => "b".repeat(64),
  });
  const result = await runPlatformBackupPipeline(project, deps);
  assert.equal(result.outcome, "changed-stored");
  assert.equal(calls.store, 1);
  assert.equal(calls.reverify, 0);
  assert.ok(logs.some((line) => line.startsWith("changed-stored ")));
});

test("missing stored fingerprint is treated as changed", async () => {
  const { deps, calls } = harness({
    fingerprintStoredBackup: async () => null,
  });
  const result = await runPlatformBackupPipeline(project, deps);
  assert.equal(result.outcome, "changed-stored");
  assert.equal(calls.store, 1);
  assert.equal(calls.reverify, 0);
});

test("re-verify failure stores the fresh dump", async () => {
  const { deps, logs, calls } = harness({
    reverify: async () => {
      calls.reverify += 1;
      throw new Error("disposable postgres exited 1");
    },
  });
  const result = await runPlatformBackupPipeline(project, deps);
  assert.equal(result.outcome, "changed-stored");
  assert.equal(result.backupId, "backup-new");
  assert.equal(calls.reverify, 1);
  assert.equal(calls.store, 1);
  assert.equal(calls.verify, 1);
  assert.ok(logs.some((line) => line.includes("unchanged reverify failed; storing fresh dump")));
  assert.ok(logs.some((line) => line.startsWith("changed-stored ")));
});
