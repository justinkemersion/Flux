---
title: Production hardening
description: Operational and security practices for running Flux-backed apps in production.
section: guides
---

# Production hardening

Production is where implicit assumptions break: TLS trust, secret rotation, rate limits, and observability.

## What you will learn

- TLS and CA trust patterns for Node clients
- Why gateway and DB limits matter on shared clusters
- Pointers to internal ops docs

## The idea

- Prefer **`NODE_EXTRA_CA_CERTS`** (or system trust) over disabling TLS verification globally.
- On **v2**, dashboard mesh probes (`FLUX_TENANT_PROBE_GATEWAY_URL`) call the tenant API through the gateway with the public tenant `Host`. Dedicated projects are probed at their PostgREST container (`http://flux-<hash>-<slug>-api:3000/`) and then the public origin, on `/`, because dedicated PostgREST treats `/health` as a table lookup. Archived projects are not probed. That mesh probe is separate from gateway `GET /health` (liveness) and `GET /health/deep` (system-database readiness). See `docs/OPERATOR-GATEWAY-HEALTH.md`.
- Treat gateway signing keys like database superuser passwords: rotation plans, access logging, least privilege.

## How it works

Review:

- `docs/production-security-audit.md` — audit framing
- `docs/OPERATIONS.md` — namespaced project rebuild runbook (Hetzner)
- `docs/OPERATOR-GATEWAY-HEALTH.md` — gateway `GET /health` (liveness) vs `GET /health/deep` (readiness)

**Self-hosted operators — control plane:** **`flux migrate`** runs **`pg_dump` inside the dashboard/control-plane container** against the shared cluster. That image must include PostgreSQL **client** tools on **`PATH`** inside the process that handles **`/api/cli/v1/migrate`**; restarting an old container without rebuilding leaves **`pg_dump` missing** at runtime. App builders on **hosted** Flux cannot fix this in their own repo—see hosted vs self-hosted notes under [Pooled → dedicated migrate](/docs/guides/v2-to-v1-migrate) troubleshooting.

### Backup storage and verification (self-hosted only)

Three environment variables shape where backups live and how `flux backup verify` is run. Hosted Flux manages these for you; on a self-hosted install the operator owns them:

- **`FLUX_BACKUPS_LOCAL_DIR`** — primary backup volume on the control plane host. Default `/srv/flux/backups`. Must be writable by the `flux-web` process (uid `1001` in the shipped image). Backups are stored as `<projectId>/<backupId>.dump`.
- **`FLUX_BACKUPS_OFFSITE_DIR`** — secondary directory the offsite replicator copies to when R2 is **disabled**. Default `/srv/flux/backups-offsite`. Useful for same-host replication during testing.
- **`FLUX_BACKUP_VERIFY_POSTGRES_IMAGE`** — image used for the disposable Postgres container during `flux backup verify`. Default `postgres:17-alpine`. Override only if your tenant Postgres major version differs and you need to align them.

#### Cloudflare R2 offsite replication (optional)

When `FLUX_R2_BACKUPS_ENABLED=true`, completed backups upload to R2 (S3-compatible) immediately after the local artifact is written. Object keys:

```txt
{FLUX_R2_BACKUP_PREFIX}/flux/v1/{projectHash}/{backupId}.dump   # v1 dedicated
{FLUX_R2_BACKUP_PREFIX}/flux/v2/{tenantId}/{backupId}.dump      # v2 shared (catalog project UUID)
```

Set these in `docker/web/.env` next to compose (see [`docker/web/.env.example`](../../../docker/web/.env.example)):

| Variable | Purpose |
|----------|---------|
| `FLUX_R2_BACKUPS_ENABLED` | `true` to enable R2 upload |
| `FLUX_R2_BACKUP_BUCKET` | Bucket name (e.g. `vsl-base-flux-backups`) |
| `FLUX_R2_BACKUP_PREFIX` | Key prefix (e.g. `prod`) |
| `FLUX_R2_ENDPOINT` | `https://<account_id>.r2.cloudflarestorage.com` |
| `FLUX_R2_REGION` | `auto` |
| `FLUX_R2_ACCESS_KEY_ID` / `FLUX_R2_SECRET_ACCESS_KEY` | R2 API token credentials (server env only) |
| `FLUX_R2_BACKUPS_STRICT` | Optional — when `true`, backup create fails if offsite upload fails |
| `FLUX_R2_USAGE_FREE_TIER_GIB` | Optional — free-tier storage compared as GiB (default **10**). Byte form: `FLUX_R2_USAGE_FREE_TIER_BYTES` |
| `FLUX_R2_USAGE_WARN_GIB` | Optional — ops-audit **WARN** when summed object bytes reach this many GiB (default **5**, 50% of 10 GiB). Byte form: `FLUX_R2_USAGE_WARN_BYTES` |
| `FLUX_R2_USAGE_FAIL_GIB` | Optional — ops-audit **FAIL** at this many GiB (default **8**, 80% of 10 GiB). Byte form: `FLUX_R2_USAGE_FAIL_BYTES` |
| `FLUX_R2_USAGE_EXTRA_BUCKETS` | Optional — comma-separated extra bucket names listed with the same `FLUX_R2_*` token. **AccessDenied is a WARN**, not a FAIL. Leave unset unless the token can list those buckets |
| `FLUX_R2_USAGE_SKIP` | Optional — `1` / `true` / `yes` skips the storage check |

**Trust model:** R2 is an offsite replication layer only. Destructive gates (`flux nuke`, dashboard delete, etc.) still require a **restore-verified local** backup — offsite upload alone does not satisfy the gate.

**Free-tier storage headroom (ops-audit):** `bin/ops-audit.sh` always runs a cheap `ListObjectsV2` sum against the configured backup bucket when `FLUX_R2_BACKUPS_ENABLED=true` (the whole bucket — `FLUX_R2_BACKUP_PREFIX` is not a filter). Example line: `R2 storage: 80.0 MiB / 10 GiB free-tier (0.8%)`. Well under the WARN bar is **OK** (no email). Crossing WARN/FAIL uses the existing weekday ops-audit alert path (Resend when the run has FAIL/WARN). This does **not** change retention deletes, `FLUX_R2_BACKUPS_STRICT`, or `ops-watch`. Helper: [`bin/ops-audit/r2-usage.mjs`](../../../bin/ops-audit/r2-usage.mjs) (`node bin/ops-audit/r2-usage.mjs --help`). Account ids in R2 hostnames are redacted; credentials are never printed.

#### Platform minimum backup freshness (self-hosted)

Separate from the destructive gate, the hourly backup scheduler enforces a **platform minimum backup freshness** floor: the newest **restore-verified** backup should be within `FLUX_MIN_BACKUP_INTERVAL_DAYS` (default **7**). When a project is stale, the scheduler dumps it (up to `FLUX_MIN_BACKUP_MAX_PIPELINES_PER_TICK` projects per tick; default **1** for production safety) and compares a content fingerprint with the latest restore-verified backup. The fingerprint is a SHA-256 of the custom-format archive's schema and table data (`pg_dump -Fc`). Header timestamps, file offsets, `pg_dump` dump IDs, catalog object OIDs, and the cluster `DATABASE` / `DATABASE PROPERTIES` entries are left out of the digest: on `v2_shared` those dump IDs are assigned across the whole shared database, so another tenant's new object moves later IDs and dependency-list order in an unchanged project's archive, and recreating or restoring the same schema assigns new catalog OIDs while `pg_restore` SQL stays the same. `DATABASE PROPERTIES` records every `ALTER ROLE … IN DATABASE` setting on the shared database, including the `statement_timeout` Flux sets when it provisions another tenant. `pg_restore -f -` prints those properties only with `--create`, so the tenant SQL stays the same. Dump IDs are renumbered to position among the kept entries before hashing, and dependency lists are sorted after that renumbering. Large-object OIDs are left out; the blob bytes still count. Custom format has no `\restrict` key in the file (`pg_restore` may print one when it emits SQL). Data blocks are zlib deflate streams without a gzip mtime, and those bytes are hashed, so identical rows stay identical. A `pg_dump` or compression change stores a fresh backup. The digest is a sidecar file `<dump>.fingerprint` (`flux-pgdump-custom-v4` plus the SHA-256). Sidecars from `flux-pgdump-custom-v1`, `flux-pgdump-custom-v2`, and `flux-pgdump-custom-v3` are ignored and recomputed from the local dump. `checksum_sha256` stays the raw file hash and is not reused. No catalog migration. A backup with no sidecar is hashed from its local dump the first time; if that file is missing or unreadable, the scheduler treats the project as changed.

When the fingerprint matches and the stored dump's `created_at` is younger than `FLUX_MIN_BACKUP_RETENTION_DAYS` (default **30**), the new dump is deleted. Nothing is uploaded to R2 and no backup row is inserted. The scheduler restore-verifies the existing local artifact and refreshes `restore_verification_at` on success. Logs: `skipped-unchanged-reverified`. A matching dump whose `created_at` is 30 days old or older is stored anyway (`forced-fresh`), because a re-verify must not postpone that clock. A different fingerprint, or a missing one, is stored (`changed-stored`). If re-verify fails, the existing row stays `restore_verified` and the fresh dump is stored and verified. Restore-verify stubs per-tenant roles named by the archive (`t_<shortId>_role`, `t_<shortId>_ddl`, and other non-reserved roles in policies, owners, grants, or default privileges) as `NOLOGIN` with no `BYPASSRLS`, then requires `pg_restore` to exit 0 with no ignored errors. The scheduler runs inside `flux-web`. After upgrading that image, re-check an existing artifact with `flux backup verify -p <slug> --hash <hash> --latest` (this does not write a new dump). The next scheduler tick considers a project only when it is still not platform-fresh; a restart runs one tick immediately, still capped by `FLUX_MIN_BACKUP_MAX_PIPELINES_PER_TICK` unless that process has never completed a tick. `flux backup create` from the CLI always stores a new dump.

| Variable | Default | Role |
|----------|---------|------|
| `FLUX_MIN_BACKUP_INTERVAL_DAYS` | `7` | Max age of newest restore-verified backup before scheduler queues a pipeline |
| `FLUX_MIN_BACKUP_RETENTION_COUNT` | `4` | Minimum restore-verified backups kept locally (older verified rows may be deleted) |
| `FLUX_MIN_BACKUP_RETENTION_DAYS` | `30` | Only delete verified backups older than this *and* beyond the count floor |
| `FLUX_MIN_BACKUP_MAX_PIPELINES_PER_TICK` | `1` | Cap full backup pipelines per scheduler tick (raise to `2`–`3` after observing CPU/disk) |
| `FLUX_MIN_BACKUP_BOOTSTRAP_MAX_PIPELINES` | `10` | On the scheduler's **first tick** (immediate on startup), run up to this many stale projects before falling back to the per-tick cap |
| `FLUX_MIN_BACKUP_EXCLUDE_SLUGS` | — | Extra comma-separated slugs (built-in: `flux-system`, `static`) |
| `FLUX_MIN_BACKUP_EXCLUDE_USER_IDS` | — | Extra user ids (demo user from `FLUX_DEMO_USER_ID` is merged automatically when set) |

Each hourly tick runs retention over **every non-excluded project**, in project-id order, including projects that did not get a new backup that hour. The sweep deletes restore-verified rows past the count and age window. It sorts those rows by `restore_verification_at`, so a re-verified backup stays the newest verified row and is never deleted, including when its `created_at` is older than the retention age. It deletes `failed` or `restore_failed` rows only when a newer restore-verified backup exists, and it never deletes the newest backup. Unverified complete backups are not counted toward the floor of four. When a row is removed, Flux also deletes its offsite replica (R2 object, or the filesystem copy under `FLUX_BACKUPS_OFFSITE_DIR`). A missing remote object is non-fatal — the sweep logs and continues. Objects uploaded before this behavior shipped may still need a one-time bucket cleanup. KEEP floors (`FLUX_MIN_BACKUP_RETENTION_COUNT` / `DAYS`) are unchanged.

Freshness is visible in the dashboard Database tools panel and CLI backup list/create responses. It does **not** add HTTP 412 blocks beyond the existing restore-verified destructive gate.

The CLI runs on your laptop but backup I/O executes inside `flux-web`; R2 credentials belong on the control-plane host/container, not in app repos.

Both `FLUX_BACKUPS_*` paths must exist and be writable by the control-plane process before the first `flux backup create`. The shipped Docker compose mounts them as named volumes; if you run flux-web outside the canonical compose layout, `chown` the directories to uid `1001` or set the env vars to paths the process can already write to.

The user-facing trust contract (what backups guarantee, the three trust states) is engine-independent and lives in [Backups](/docs/concepts/backups). This section is purely about where bytes physically land on the operator's host.

**Periodic audit (self-hosted):** from the repo on your laptop or the server checkout, run `bin/ops-audit.sh --remote` (SSH defaults match `bin/sync-env-remote.sh`). Add `--deep` for backup-catalog trust rows and **platform minimum backup freshness** (restore-verified age vs `FLUX_MIN_BACKUP_INTERVAL_DAYS`); add `--smoke` to GET each tenant API through `flux-node-gateway` (see `bin/ops-audit-smoke.projects.example`). The scheduler restore-verifies stale projects automatically; `--deep` still warns when the newest restore-verified backup is missing or overdue. Schema-only empty v2 tenants (zero user tables) can be restore-verified — they are not treated as `restore_failed` once the tenant schema and empty dump TOC match. Every run also checks **R2 free-tier storage headroom** when offsite backups are enabled (WARN at 5 GiB / FAIL at 8 GiB of the 10 GiB Standard allowance; quiet when well under). For unattended paging (error-only), see [Error-only Docker / host watcher](#error-only-docker--host-watcher-optional) and `bin/ops-watch.sh`.

#### Email alerts for scheduler / ops failures (optional)

Production currently logs backup-scheduler failures; it does **not** send mail unless you opt in. Set these on the **control plane** (`docker/web/.env`, then recreate `flux-web`).

**Cloudflare Email Routing caveat:** `vsl-base.com` inbound mail uses [Cloudflare Email Routing](https://developers.cloudflare.com/email-routing/). That product is **receive-only** (MX → destination mailbox). It does **not** provide SMTP or an outbound API. Pointing `FLUX_SMTP_HOST` at Cloudflare will not deliver alerts. Use a send provider.

**Primary path — Resend HTTP API** (SMTP not required):

| Variable | Role |
|----------|------|
| `FLUX_ALERT_EMAIL_TO` | Recipient list (comma-separated). **Required to enable.** Production destination: `justin@vsl-base.com` |
| `FLUX_RESEND_API_KEY` | Resend API key (`re_…`). **Required for the primary path.** Create at [resend.com/api-keys](https://resend.com/api-keys) |
| `FLUX_ALERT_EMAIL_FROM` | Optional From. Default `Flux Alerts <onboarding@resend.dev>` (Resend bootstrap). After DNS verify, use e.g. `alerts@vsl-base.com` |
| `FLUX_ALERT_EMAIL_DEDUPE_HOURS` | Same fingerprint at most once per this many hours (default **6**). Stops hourly held-in-trust / offsite retries from flooding the inbox |
| `FLUX_RESEND_TIMEOUT_MS` | Resend HTTP timeout (default **15000**). Send failures are logged and never abort a backup |

**Resend DNS (brief):** In the Resend dashboard add domain `vsl-base.com` (or a dedicated send subdomain). Add the SPF + DKIM TXT records Resend shows in Cloudflare DNS. Do **not** replace the Email Routing **MX** records — those stay for inbound `justin@vsl-base.com`. Until the domain shows verified, keep `FLUX_ALERT_EMAIL_FROM` on `onboarding@resend.dev`. After verify, set From to `alerts@vsl-base.com` (or another address on the verified domain).

**Fallback — generic SMTP** (only if you have a real outbound relay; unused for sending when `FLUX_RESEND_API_KEY` is set):

| Variable | Role |
|----------|------|
| `FLUX_SMTP_HOST` / `FLUX_SMTP_PORT` / `FLUX_SMTP_USER` / `FLUX_SMTP_PASS` | Generic SMTP. Port **587** uses STARTTLS when advertised; port **465** uses implicit TLS |
| `FLUX_SMTP_URL` | Alternative: `smtp://user:pass@host:587` or `smtps://user:pass@host:465` |
| `FLUX_SMTP_SECURE` | Optional. `true` forces implicit TLS; default is implicit TLS only when the port is `465` |
| `FLUX_SMTP_TIMEOUT_MS` | SMTP I/O timeout (default **15000**) |

If `FLUX_ALERT_EMAIL_TO` is unset, or neither Resend nor SMTP is configured, alerting is a no-op (one debug log).

The backup-scheduler emails when: a platform freshness pipeline fails (includes `slug:hash` and `restore_failed` / other errors), offsite replication fails (including hourly retries of a held-in-trust upload), artifact validation fails, retention sweep fails, or a scheduler tick hard-fails. Messages are short: project identity when known, error, UTC timestamp.

#### Error-only Docker / host watcher (optional)

The same Resend path can page on **host/Docker problems** — never on a healthy tick. Enable it on the control plane (`docker/web/.env`), then recreate `flux-web`. Host crontab is empty on the production box; this watcher is an in-process flux-web scheduler (same pattern as backup-scheduler / fleet-monitor) and shells `docker` via the socket already mounted in prod.

| Variable | Default | Role |
|----------|---------|------|
| `FLUX_OPS_WATCH_ENABLED` | unset (off) | `1` / `true` / `yes` starts the tick. Required to enable. |
| `FLUX_OPS_WATCH_INTERVAL_MS` | `900000` (15m) | Tick interval. First tick is immediate. |
| `FLUX_OPS_WATCH_DISK_ALERT_PERCENT` | `90` | Email when `/`, `/srv`, or `/var/lib/docker` is at least this full (ops-audit high watermark). 80% stays an ops-audit WARN only. |
| `FLUX_OPS_WATCH_LOG_MINUTES` | `15` | Docker log `--since` window for named core services |
| `FLUX_OPS_WATCH_LOG_TIMEOUT_MS` | `8000` | Hard timeout for each `docker logs`. The child is SIGTERM'd, then SIGKILL if it is still alive. Timeout / SIGTERM / SIGKILL is a skip, not a page. |
| `FLUX_OPS_WATCH_LOG_TAIL` | `80` | Max lines per container (bounds noisy json-file tails such as `flux-postgres-v2`) |
| `FLUX_OPS_WATCH_LOG_CONTAINERS` | `flux-web,flux-gateway,flux-node-gateway,flux-postgres-v2` | Fatal / panic / OOM lines only — not general stderr |

**What it emails** (fingerprint examples; same `FLUX_ALERT_EMAIL_DEDUPE_HOURS`, default 6h):

- Core / v2 stack missing, exited, unhealthy, or restarting — `docker:exited:flux-web`, `docker:unhealthy:flux-postgres-v2`, `docker:restarting:flux-node-gateway`, `docker:missing:flux-gateway`
- Unexpected tenant-stack exits (`flux-<7hex>-*`)
- Disk ≥ threshold — `disk:root:94`
- Core log matches — `log:fatal:flux-web`

**Exited-tenant filter** (intentional stops are silent): skip `flux-backup-verify-*`, `flux-ops-watch-*`, `*-canary`; skip exited tenants with no catalog row (orphan / leftover test — same class as `ops-audit` WARN); skip catalog `lifecycle_state` `dormant` / `archived`; skip catalog `health_status=stopped` (dashboard power-off / `flux reap`). Restarting / unhealthy still alert.

Host disk is sampled with a one-shot `docker run --rm -v /:/host:ro` using the running `flux-web` image, then **`df -P` on `/host`, `/host/srv`, and `/host/var/lib/docker` only**. A bare `df` walks `/host/run/docker/netns/*` and fails with Permission denied — that is treated as a tooling skip (logged, **not** emailed). `/srv/apps` is **not** checked — there is no control-plane convention for expected compose projects there.

Tooling failures (disk helper permission errors, `docker logs` timeout / exit 143) are **not** findings and do not page. Only real container/disk/log-match problems email Justin.

`bin/ops-watch.sh` is the host/SSH sibling (`--remote`, `--json`): error-only, same filters, **does not send mail**. Use it for a one-shot check. Do not also cron it while the flux-web tick is enabled or you will double-page after a 6h dedupe window (in-memory vs none). Its `docker logs` reads run under `timeout -k` (`FLUX_OPS_WATCH_LOG_TIMEOUT_SECONDS`, default 8, then SIGKILL after `FLUX_OPS_WATCH_LOG_KILL_AFTER_SECONDS`, default 5) so a stuck read cannot outlive the check. The fatal/panic patterns are word boundaries (`\bfatal\b`, `\bpanic(ked)?\b`).

**Docker json-file rotation.** `flux-gateway` and `flux-node-gateway` already cap logs at `max-size: 20m`, `max-file: 5`. The same caps are set on `flux-web`, `flux-postgres-v2`, `flux-pgbouncer`, and `flux-postgrest-pool`. Docker applies a logging change only when that container is recreated. `./bin/deploy-web.sh` brings up only `flux-web`. `docker compose up` on `docker/v2-shared/docker-compose.yml` (`./bin/deploy-v2-shared.sh`, `./bin/restart-v2-shared.sh`, `./bin/deploy-all.sh`) recreates a service whose config changed, including `flux-postgres-v2`. The planned command for that Postgres recreate, the restore-verified backup pre-check, and the expected v2 outage are in [`docs/OPERATIONS.md`](../../OPERATIONS.md).

**Limitation:** if `flux-web` itself is down, this tick cannot send. Dashboard down is the signal; `./bin/ops-watch.sh --remote` from a laptop still works.

**Setup**

1. Put `FLUX_ALERT_EMAIL_TO=justin@vsl-base.com` and `FLUX_RESEND_API_KEY=re_…` in `docker/web/.env` (see [`docker/web/.env.example`](../../../docker/web/.env.example)). SMTP vars are optional.
2. Recreate the control plane so `flux-web` reloads env: `docker compose -f docker/web/docker-compose.yml up -d --force-recreate` (or `./bin/deploy-web.sh` / `./bin/launch-web.sh --sync-env-apply`).
3. Confirm `docker logs flux-web` has no `ops-alert-email: send failed` after the next scheduler error.
4. To enable the host/Docker watcher, also set `FLUX_OPS_WATCH_ENABLED=1` in the same `.env`, recreate `flux-web`, and confirm `ops-watch: started` in `docker logs flux-web`. A healthy tick is silent.

This is **operator-only** visibility. It does not change backup trust tiers or destructive gates.

## Example

For multi-region or multi-cluster, document **which** Postgres cluster holds a tenant before running destructive maintenance.

## Next steps

- [Threat model](/docs/security/threat-model)
- [Environment variables](/docs/reference/env-vars)
- [Pooled → dedicated migrate](/docs/guides/v2-to-v1-migrate)
