# PostgreSQL availability

The Compose stack runs PostgreSQL 17 under Patroni 4.1.5: `pg1`, `pg2`, and
`pg3` each have a separate persistent volume. Three etcd members elect and
track the primary. The `db` HAProxy service sends connections only to the
node whose Patroni `/primary` endpoint reports that it holds the leader lock.
Applications keep using `db:5432` or host port `5433`.

## Operation

```powershell
docker compose exec pg1 patronictl -c /etc/patroni.yaml list
docker compose logs -f db pg1 pg2 pg3 etcd-1 etcd-2 etcd-3

# SQL through the current primary, regardless of which node is leader
docker compose exec pg1 psql -h db -U tracker -d tracker
```

Use another healthy node in place of `pg1` when needed. PostgreSQL nodes have
no host ports. Their local socket permits container administrators to run
SQL; network connections require the password from `.env`. Replication uses
the existing `tracker` administrator account, which was already a superuser
in the original local setup.

One standby must acknowledge commits (`synchronous_mode_strict`, count 1).
Both standbys receive WAL, but only one is required to be synchronous at a
time. Losing both blocks commits until a synchronized standby returns.
Patroni selects an eligible synchronized standby on primary failure. Allow
roughly 5–30 seconds for detection, promotion, and routing; in-flight work can
fail, and callers must retry their transaction as appropriate. The proxy
closes connections to a node when it loses primary status. SQL transactions
are never automatically replayed by the proxy.

Do rolling maintenance one node at a time, waiting for streaming replication
to recover before touching the next node. The former leader automatically
rejoins using `pg_rewind` when necessary. WAL hints support rewind on the
existing volume; fresh clusters also enable data checksums. Retained WAL is
bounded at 1 GB per replication slot; a standby offline too long may require
operator reinitialization with `patronictl reinit` after confirming the leader
and taking a backup.

Bootstrap configuration in `patroni.yaml` is applied only when etcd has no
cluster state. Later policy changes require `patronictl edit-config`; editing
`bootstrap.dcs` alone does not change a running cluster. Keep etcd volumes
together with the PostgreSQL volumes. Do not erase quorum state or force a
second primary to recover a stopped node.

## Migrating the previous standalone database

The current workspace was migrated using an offline copy of its original
`postgres_data` volume. The retained backup volume is
`mal-tracker_postgres_pre_ha_20261128`; it is outside Compose and survives
`docker compose down --volumes`.

For another checkout still running the old standalone service, first build
the new image. Stop host workers and close extension playback tabs, then
stop the APIs and old database and copy its volume before starting Patroni.
These commands assume the default Compose project name `mal-tracker`:

```powershell
docker compose build pg1
docker compose stop tracker db
$backupVolume = "mal-tracker_postgres_pre_ha_$(Get-Date -Format yyyyMMddHHmmss)"
docker volume create $backupVolume
docker run --rm --user root --entrypoint bash -v mal-tracker_postgres_data:/source:ro -v "${backupVolume}:/backup" postgres:17 -ec 'test -z "$(ls -A /backup)"; cp -a /source/. /backup/; test -f /backup/PG_VERSION'
```

Proceed only if the copy exits successfully. Run
`docker compose up -d --build --wait` and inspect `patronictl list` for one
leader and two streaming standbys. `pg1` adopts the original PostgreSQL 17
data directory; the others clone it. Fresh clusters create the `tracker`
database and apply `db/init.sql` through the Patroni post-init hook.

All three PostgreSQL volumes and etcd state must be treated as one cluster.
Restoring an old physical backup requires stopping the cluster and restoring
to separate volumes with matching recovery configuration. Never start an
old standalone copy alongside the active cluster as a writable primary.

## Limits

This is container/process redundancy on a single Docker host. The Docker
host, `db` proxy, API load balancer, and RabbitMQ remain single points of
failure. Host-level availability needs separate machines, independent
storage, and redundant client routing. Replication also propagates accidental
deletes: `db-backup` writes hourly logical dumps to the host `backups/`
directory. On a fresh cluster, `DB_AUTO_RESTORE=true` restores the latest dump
before Patroni becomes ready. See the root README for recovery details. The
migration copy is a one-time recovery point, not a recurring backup.

References: [Patroni migration](https://patroni.readthedocs.io/en/latest/existing_data.html)
and [replication modes](https://patroni.readthedocs.io/en/latest/replication_modes.html).
