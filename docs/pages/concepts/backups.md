---
title: Backups
description: What a Flux backup is, what it guarantees, and the trust states that decide whether you can rely on it.
section: concepts
---

# Backups

A Flux backup is a custom-format `pg_dump` archive of a project's data. It is created on demand or on a schedule, validated as a file, and only counts as **trustworthy** once a real `pg_restore` has succeeded against it in a disposable Postgres.

## What you will learn

- What a backup contains on **v1 dedicated** versus **v2 shared**
- The three trust states a backup moves through
- What backups guarantee and what they do not
- How backups gate destructive actions like `flux nuke`

## The idea

Backups exist to answer one question: **can this project's data be brought back if it is lost or corrupted right now?** The answer is "yes" only when a backup has been **created, validated, and restore-verified**. Anything short of that is a backup that *might* work; Flux is deliberate about not pretending otherwise.

## Two backup shapes

The same `flux backup` commands behave differently per engine because the underlying data shape is different.

| Engine | Backup contents | Catalog `kind` | Trustworthy use |
|--------|-----------------|----------------|-----------------|
| **v1 dedicated** | The full project Postgres database (`pg_dump -Fc` of the dedicated container) | `project_db` | Restoring this project's database, on this stack or another |
| **v2 shared** | Only the tenant API schema (`pg_dump -Fc --schema=t_<shortId>_api --no-owner --no-acl`) | `tenant_export` | Portable export of *your* tenant's tables and data — moving them, archiving them, importing into your own Postgres |

The v2 shape is intentionally narrower: a v2 backup is **not** a backup of the shared cluster. Shared-cluster disaster recovery is a platform operations concern (physical backups, WAL archiving, point-in-time recovery), separate from your project. A v2 backup gives you portability and an exit path; it does not give you cluster DR.

This is why `flux backup` on v2 is sometimes described as a **portable tenant export**. The mechanic is the same as v1 (custom-format archive, restore-verified in a disposable database), but the contract surface is different.

## The three trust states

Every backup moves through up to three states. The CLI and dashboard surface them as labels you can act on:

| State | What it means | What it lets you do |
|-------|---------------|---------------------|
| **Artifact validated** | The dump file exists on the control plane, has a non-zero size, and its checksum matches what the upload reported. | Confirms the file is *physically* there. Does **not** confirm it is restorable. |
| **Restore-verified** | A real `pg_restore` against this file succeeded in a disposable Postgres container, with exit 0 and no ignored errors. Flux first stubs `NOLOGIN` roles the archive names (`t_<shortId>_role`, `t_<shortId>_ddl`, and any other non-reserved role in a policy, owner, grant, or default privilege) with no superuser and no `BYPASSRLS`, then removes the container. For a non-empty project the schema and at least one non-system table come back; for a **schema-only empty v2 tenant** (`tenant_export` with zero user tables) the tenant schema must exist after restore **and** the dump TOC must also be empty of tables (so a corrupt restore of a non-empty dump still fails). | This is the only state that makes the backup **trustworthy** for production restore decisions. |
| **Offsite replicated** | A copy of the validated file lives in offsite storage (Backblaze B2, S3-compatible bucket, etc.). | Survives loss of the control-plane host. Independent of restore-verification. |

These are independent dimensions. A backup can be **artifact validated** and **offsite replicated** but not yet **restore-verified** — meaning the file is durably stored but you do not yet know whether it actually restores. The `restore-verified` flag is the one that gates trust.

The internal classifier names these tiers `artifact_pending`, `pipeline_incomplete`, `not_restore_verified`, `restore_verified` (called `restorable` in UI), `restore_failed`, and a few edge states. The dashboard and CLI translate them into the three readable labels above; the underlying tier names appear in detailed CLI output when you need to debug a stuck backup.

## What backups guarantee, and what they do not

| Guarantee | Limit |
|-----------|-------|
| The newest **restore-verified** backup of your project will restore that project's data into a Postgres of the same major version. | A backup is only as fresh as its last successful run. Between runs, recent writes are not protected. |
| v1 backups capture the full project database; v2 backups capture the tenant API schema in full. | v2 backups do **not** capture other tenants on the shared cluster, cluster-global objects, or roles. They are intentionally portable, not cluster-comprehensive. |
| Restoring a v1 backup into the same engine is a known-good path. | Restoring a v2 backup into a different engine (for example, importing a `tenant_export` into a fresh v1 dedicated stack) is supported but is a **migration**, not a like-for-like restore. |
| Offsite replication, when enabled, gives you durability against control-plane host loss. | Restoring from offsite alone is only safe when the offsite copy is itself restore-verified. "Uploaded" is not the same as "restorable." |

Flux backups are infrastructure for **your** business continuity decisions; they are not a guarantee that any particular dataset is safe. A clear way to think about it: Flux maintains backup *machinery*; you maintain backup *policy*.

## Backups and destructive actions

Flux uses the trust state to gate a small number of destructive CLI actions. The most prominent is `flux nuke`, which refuses to remove a project unless the latest backup is restore-verified. Teardown is **mode-aware**: dedicated projects lose their Docker stack; pooled projects are deprovisioned from the shared cluster (schema, roles, tenant ledger) and only then dropped from the catalog.

```bash
flux nuke bloom-atelier --hash 0a1b2c3
# Refuses if the latest backup is not restore-verified.
# Override with --skip-backup-check (dangerous, prints a clear warning).
```

The intent is not paternalistic — the override exists, and it works. The intent is to make "destroy without a verified backup" a deliberate choice, not a default one.

Other destructive flows (engine migration, schema reset patterns) follow the same pattern: do the SQL after a `flux backup verify --latest` succeeds, not before.

## Where backups live

By default, backups are written to a control-plane Docker volume. On hosted Flux this is fully managed; on self-hosted installs the operator chooses the path with `FLUX_BACKUPS_LOCAL_DIR` (and `FLUX_BACKUPS_OFFSITE_DIR` for the offsite mirror). See [Production hardening](/docs/guides/production-hardening) for the operator side; an app builder on hosted Flux does not need to think about either path.

Retention is tier-dependent. Free projects get a small handful of recent backups; paid tiers get longer retention windows. The exact policy lives on the project page in the dashboard, not in this document, because it is the part most likely to evolve.

On self-hosted installs, the control plane also enforces a **platform minimum backup freshness** floor: the newest **restore-verified** backup must be within a configured age (default seven days). This is scheduler-driven visibility and hygiene — it does **not** add a new destructive-action block beyond the existing restore-verified gate.

## Scheduling

| Engine | Automatic schedule | On-demand |
|--------|---------------------|-----------|
| **v1 dedicated** | Hourly scheduler when restore-verified backup is older than the platform minimum (default 7 days) | Yes — `flux backup create` any time |
| **v2 shared** | Same platform minimum freshness scheduler as v1 | Yes — `flux backup create` any time |

When a project is due, the scheduler dumps it and fingerprints the custom-format archive. The fingerprint is a SHA-256 of that project's schema and table data. Header timestamps and file offsets are left out. `pg_dump` dump IDs — the table-of-contents id, each dependency list, and each data-block id — are renumbered to the entry's position among the kept entries, and dependency lists are sorted after that. `pg_dump` assigns those IDs across the whole database, so on a shared cluster an object created for another tenant moves the IDs in this project's archive while its schema and rows stay the same. IDs that point at objects left out of this archive are omitted; the count of those outside references is kept. Catalog object OIDs are left out as well: recreating the same schema, or restoring it, assigns new OIDs while definitions, owners, and rows stay the same. Large-object OIDs are left out; the blob bytes still count. `DATABASE` and `DATABASE PROPERTIES` entries are left out, and later entries are renumbered without them. `pg_dump --schema` still writes those cluster entries, and `DATABASE PROPERTIES` records every `ALTER ROLE … IN DATABASE` setting on the shared database. Provisioning another tenant adds such a setting and changes this project's archive while `pg_restore -f -` SQL stays the same, because that SQL prints database properties only with `--create`. Definitions, owners, and the compressed table-data bytes still count, so a real schema or data change stores a new backup. A `pg_dump` version or compression change stores a new backup too. The digest is stored in a `<dump>.fingerprint` sidecar (`flux-pgdump-custom-v4` plus the SHA-256). There is no catalog column for it. A sidecar from an earlier algorithm (`flux-pgdump-custom-v1`, `flux-pgdump-custom-v2`, or `flux-pgdump-custom-v3`) is ignored and the local dump is hashed again. A missing local file or an unreadable archive counts as changed.

If that fingerprint matches the latest restore-verified backup and the stored dump's `created_at` is younger than the retention age (`FLUX_MIN_BACKUP_RETENTION_DAYS`, default 30), Flux deletes the new dump. It does not insert a backup row and it does not upload to R2. It restore-verifies the existing local artifact again and, on success, refreshes `restore_verification_at`. That refresh is what the 7-day due check reads. `created_at` stays put, so the next time the project is due after the stored dump is 30 days old or older, Flux stores a new backup even when the bytes still match. If the re-verify fails, the existing row stays restore-verified and the fresh dump is stored and verified as a normal backup. Scheduler logs use `skipped-unchanged-reverified`, `forced-fresh`, and `changed-stored`.

On-demand `flux backup create` always stores a new backup. The destructive-action gate is unchanged: the newest backup must be restore-verified, with no age limit.

The scheduler then runs artifact validation and restore verification when it kept the new dump, and a retention sweep either way. Each hourly tick sweeps every non-excluded project in project-id order, including projects that are not due for a new backup. Retention removes restore-verified rows past the count and age window (local artifact plus matching offsite replica). Rows are ordered by `restore_verification_at`, so a backup that was just re-verified stays the newest verified backup and is not deleted. It also removes `failed` and `restore_failed` rows and their files once a newer restore-verified backup exists for that project, and it never deletes the newest backup. A backup that fails during create, including a strict-mode offsite upload that fails the row, records artifact validation and restore verification as `skipped`. A complete local backup whose non-strict offsite copy failed can still be validated and restore-verified; the offsite retry queue selects `status=complete`. **`flux-system`**, the **`static`** showcase project, demo-owned projects (`FLUX_DEMO_USER_ID`), and optional `FLUX_MIN_BACKUP_EXCLUDE_*` lists are excluded. Self-hosted operators can optionally email those scheduler failures (pipeline, offsite, artifact validation, tick hard-fail) via Resend or SMTP — see [Production hardening](/docs/guides/production-hardening#email-alerts-for-scheduler--ops-failures-optional). The same alert env pages host/Docker errors when `FLUX_OPS_WATCH_ENABLED=1`. Unset send provider is a no-op.

User-configurable project preferences (`backup_interval_days`, etc.) may **increase** frequency or retention but never go below the platform floor. Stale freshness shows in the dashboard and CLI; it does not return HTTP 412 on delete or migrate.

## Next steps

- [Backups workflow](/docs/guides/backups) — how to create, list, verify, download, and restore in practice
- [Pooled vs dedicated](/docs/concepts/pooled-vs-dedicated) — the engine differences that shape what a backup contains
- [V1 dedicated quick SQL](/docs/guides/v1-dedicated-sql-workflows) — pre-destructive backup pattern in context
- [Pooled → dedicated migrate](/docs/guides/v2-to-v1-migrate) — how `flux migrate` interacts with backups
- [Troubleshooting](/docs/reference/troubleshooting) — restore failures, missing artifacts, and the destructive-action gate
