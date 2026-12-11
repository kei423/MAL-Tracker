# MAL Tracker

Local anime progress tracker, browser extension, MyAnimeList sync, and API traffic dashboard. The current implementaion only works for MyAnimeList users on `https://anikototv.bz/home`.

## Quick start

Requirements: Node.js 20+, Docker Desktop, and a configured `.env` (see `.env.example`). Set `DB_PASSWORD`, `RABBITMQ_PASSWORD`, `MAL_CLIENT_ID`, `MAL_CLIENT_SECRET`, `MAL_REDIRECT_URI`, and `MAL_TOKEN_KEY`. Keep host process settings `DB_HOST=127.0.0.1`, `DB_PORT=5433`, and `RABBITMQ_HOST=127.0.0.1`.

Run from the repository directory. Docker starts three API replicas, HAProxy, three PostgreSQL nodes managed by Patroni, a three-member etcd quorum, RabbitMQ, Grafana, Loki, and Alloy. Existing volumes are preserved.

```powershell
# First install for all dependencies (also required for host workers and login helper)
npm ci

# Start/rebuild the complete stack; wait for healthy services
docker compose up -d --build --wait

# Start in separate terminals and leave running
npm run queue:publish
npm run sync:worker

# Connect a MAL account
npm run mal:connect

# Optional: create a local mock user with progress for 10 random top-200 anime
npm run db:seed:dev

# Check containers and API health
docker compose ps
Invoke-RestMethod http://localhost:3000/api/db/health

# Open an interactive PostgreSQL shell (type \q to exit)
docker compose exec pg1 psql -h db -U tracker -d tracker
```

Open the API traffic [dashboard](http://localhost:3001/d/tracker-traffic/api-traffic). The API remains at `http://localhost:3000`; RabbitMQ management is at `http://localhost:15672`.

The development seed uses `MAL_CLIENT_ID` to fetch the current ranking and prints the mock user's local ID. It saves local progress only; use `mal:connect` to test the extension or MAL sync with a real account. Do not run the seed against a live database.

## Run and restart commands

```powershell
# Start or restart the whole stack after code or .env changes
docker compose up -d --build --wait

# Restart one service or all API replicas (no rebuild)
docker compose restart tracker
docker compose restart

# Test with one API instance directly on localhost:3000 (stops API HAProxy)
npm run api:single

# Restore three API instances and the load balancer
npm run api:balanced

# Stop RabbitMQ without stopping the API, database, or other containers
docker compose stop rabbitmq

# Start RabbitMQ alone and wait for its health check
docker compose up -d --no-deps --wait rabbitmq

# Follow API/load-balancer logs; show logging service logs
docker compose logs -f tracker load-balancer
docker compose logs --tail 50 alloy loki grafana

# After pressing Ctrl+C in the publisher and sync worker terminals,
# stop Compose services gracefully, preserving data
npm run shutdown

# Stop and erase Compose volumes (host backups/ remains available)
# Use only for a complete local reset.
docker compose down --volumes
```

### Database backups and recovery

The `db-backup` container saves a PostgreSQL dump when it starts and one hour
after each successful dump in `backups/` on the host. Check `docker compose logs db-backup`
and confirm a `tracker-*.dump` file exists. The directory is excluded from Git
and survives `docker compose down --volumes`; keep a copy outside this computer
if you need protection from disk failure. Dumps contain user and progress data.
Keep the same `MAL_TOKEN_KEY` in `.env` to use restored MAL credentials.

For a normal stop, use `docker compose down` followed by
`docker compose up -d --build --wait`. Named volumes retain the database, so
there is no need to restore a dump. To enable automatic recovery when Patroni
bootstraps a **new cluster**, add `DB_AUTO_RESTORE=true` to `.env` and rebuild
the PostgreSQL image with `docker compose up -d --build --wait`. On a new
cluster, the bootstrap hook selects the newest completed dump, restores it
before the database becomes healthy, and then replicas copy the restored
primary. A missing, invalid, or failed restore stops bootstrap instead of
serving an empty database. Check `docker compose logs pg1 pg2 pg3` for the restore result.
Without this setting, new clusters initialize empty as before.

This only runs when Patroni bootstraps a new cluster (including after all
PostgreSQL and etcd volumes are removed). A stopped database with intact
volumes restarts from those volumes; a lost primary with healthy standbys
recovers through replication. If PostgreSQL volumes are lost but old etcd
cluster state survives, Patroni cannot bootstrap a new cluster automatically;
recover that state as a separate operation. Backup recovery returns data as of
the dump timestamp, so requests committed after the dump can be lost.

To test automatic recovery without touching the live database, run this from
the repository directory in PowerShell while the stack is running:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/test-backup-recovery.ps1
```

The script creates a fresh backup, restores it to a disposable Compose project,
writes a test row after the backup, deletes only that project's volumes, and
times automatic recovery. It prints the restore time, restored row counts,
whether the data matched, and the one test write lost since the backup. It
cleans up the disposable cluster afterward. The timer includes cluster startup
until the database proxy is healthy; it does not measure API request retries.

For an explicit manual restore into a new database instead, leave
`DB_AUTO_RESTORE` unset, stop host publisher and worker processes, and run:

```powershell
# Pick a completed backup from the host directory.
Get-ChildItem backups\tracker-*.dump | Sort-Object LastWriteTime -Descending

# Start only the database cluster and its dependencies (with DB_AUTO_RESTORE disabled).
docker compose up -d --wait db

# Substitute the filename selected above (the file stays in backups/).
docker compose run --rm --no-deps --entrypoint pg_restore db-backup --clean --if-exists --exit-on-error --no-owner --no-privileges -d tracker /backups/tracker-YYYYMMDDTHHMMSSZ.dump

# Start the rest of the stack after the restore succeeds.
docker compose up -d --build --wait
```

Restore replaces the current database objects; use it only when you intend to
replace the database with the selected recovery point. Stop host workers and
API containers before restoring into an existing running stack. A dump is a
point-in-time copy: changes made after its timestamp cannot be recovered from
that dump. The RabbitMQ queue is stored separately; the database's pending jobs
can be republished when the host publisher starts again.

Run `api:single` after the stack is started. It keeps the database, queue, and dashboard running, and preserves the API address used by the extension and test scripts. Run `api:balanced` before the load-balancer and three-replica smoke tests.

### Test a RabbitMQ outage

Keep `npm run queue:publish` and `npm run sync:worker` running in their own terminals, then stop only the broker:

```powershell
docker compose stop rabbitmq
Invoke-RestMethod http://localhost:3000/api/db/health
```

The API remains available. New progress requests are saved as `pending` jobs in PostgreSQL, but cannot reach MAL until the broker returns. The 1-hour background MAL list import pauses for accounts with pending outgoing jobs, so it does not overwrite edits made during the outage. 

Bring back only RabbitMQ:

```powershell
docker compose up -d --no-deps --wait rabbitmq
```

The publisher reconnects within about five seconds, checks **all due, unfinished** jobs in PostgreSQL, and re-requests them even if they were marked published before the broker went down. The worker then consumes them. Existing durable messages may be delivered twice; the worker checks each job ID and progress version before updating MAL. Failed or superseded jobs are not automatically retried. Once an account has no pending outgoing jobs, periodic MAL imports resume.

## MAL request pacing

Before calling MAL, every API replica and worker passes through a shared PostgreSQL limiter, including list reads, anime lookups, OAuth token requests, and progress writes. It permits one outbound request at a time, waits the configured interval after each request, and pauses for 15 seconds after every 50 requests. The chunk counter is shared in PostgreSQL, so the boundary applies across all API replicas and workers. The stress script can submit local updates quickly; its `--delay-ms` setting does not control MAL traffic. Superseded progress jobs can finish without contacting MAL.

For an existing database, apply migration 005 before rebuilding API replicas and restarting host workers:

```powershell
Get-Content db/migrations/005-mal-rate-limit.sql -Raw | docker compose exec -T pg1 psql -h db -U tracker -d tracker -v ON_ERROR_STOP=1
Get-Content db/migrations/006-mal-request-chunking.sql -Raw | docker compose exec -T pg1 psql -h db -U tracker -d tracker -v ON_ERROR_STOP=1
docker compose up -d --build --no-deps tracker
# Restart npm run queue:publish and npm run sync:worker in their terminals.
```

New databases install the limiter table automatically. If coordination is unavailable, MAL requests fail without being sent. `npm run test:mal-rate-limit` verifies cross-connection pacing and cooldowns against isolated test tables; all outbound responses in the test are simulated.

## Stress Test

With the API running and a MAL account connected, submit episodes 1 through 500 of One Piece in order:

```powershell
# Connect the account to use for this test (also records it locally)
npm run mal:connect

# Preview the most recently connected account without posting updates
npm run stress:one-piece -- --dry-run

# Run against the account most recently connected above
npm run stress:one-piece

# Optionally pause between requests
npm run stress:one-piece -- --delay-ms 100
```

### Baseline, RabbitMQ outage, and burst demo

| Phase | Command | Default workload | Request-ID prefix | Anime ranks |
| --- | --- | --- | --- | --- |
| Healthy baseline | `npm run test:baseline` | 15 requests/s for 10 seconds (150 updates) | `baseline-` | 101-250 |
| Healthy baseline 2 | `npm run test:baseline-2` | 15 requests/s for 10 seconds (150 updates) | `baseline-2-` | 301-450 |
| RabbitMQ outage | `npm run test:outage` | 15 requests/s for 5 seconds (75 updates) | `outage-` | 601-675 |
| Burst | `npm run stress:top-100` | 100 concurrent updates | `stress-top100-` | 1-100 |
| Top-200 burst | `npm run stress:top-200` | 200 concurrent updates | `stress-top200-` | 1-200 |

```powershell
# All services running: establish the healthy API baseline
# Longer baseline durations are available, up to 30 seconds (default is 5s)
npm run test:baseline -- --duration-seconds 5

# Run the second healthy baseline against its separate anime set
npm run test:baseline-2 -- --duration-seconds 5

# Broker outage: keep steady incoming traffic, not a client-side burst
docker compose stop rabbitmq
npm run test:outage

# Recover the broker; host publisher and sync worker must remain running
docker compose up -d --no-deps --wait rabbitmq

# A separate burst of concurrent incoming API requests
npm run stress:top-100
```

To submit episode 1 for the top 200 anime as a larger opt-in burst:

```powershell
npm run stress:top-200
```

Use `--dry-run` to fetch and display the selected anime without submitting updates.

### Top 100 anime with 100 concurrent submissions

```powershell
# Fetch the ranking and preview the workload without submitting progress
npm run stress:top-100 -- --dry-run

# Submit episode 1 for all 100 anime concurrently to Tracker
npm run stress:top-100
```

### Clear the anime list after testing

```powershell
# Preview every anime that would be removed
npm run mal:clear-list -- --dry-run

# Delete every anime from the last connected account's online MAL list
npm run mal:clear-list

# Clear-list deletion also pauses for 15 seconds after every 50 deletes

# Use a longer pause of five seconds between deletions
npm run mal:clear-list -- --delay-ms 5000
```

## Load Balancing & Logging

HAProxy sends traffic round-robin to three API containers. The API and load balancer bind to localhost; PostgreSQL and RabbitMQ data remain in Docker volumes. Publisher, sync worker, and `mal:connect` are host processes and use the host addresses above.

Grafana shows dedicated rows for Tracker 1–3 and PostgreSQL pg1–pg3; all six instances are visible without selecting a replica. Each PostgreSQL **table requests** count records one application read or write against a table in `db/init.sql`, including calls from the host publisher and sync worker. PostgreSQL logs identify the physical node, so health checks and Patroni operations are excluded from that count. PostgreSQL error rate and p50/p99 latency use only sessions tagged `mal-tracker-app` by the shared API/worker database pool. Health checks use a separate `mal-tracker-health` pool; Patroni, replication, and manual SQL sessions are excluded. Historical server events without the application tag are excluded too. The API database-call log remains grouped by the Tracker replica that sent each query.

## Browser extension

Load the repository folder as an unpacked extension in Chrome/Edge at `chrome://extensions` or `edge://extensions`. Open a supported AniKoto watch page and the extension popup, choose the connected account, and approve updates. It detects anime automatically and submits progress at 90% playback. Check the popup for queued, synced, failed, or superseded status. Re-select the account after a database reset.

## Reset all local data

**This deletes local database users/tokens/progress, queued jobs, Grafana settings, and retained logs from Compose volumes. The host `backups/` directory remains available for recovery. Your online MAL list is unchanged.** Stop host workers with **Ctrl+C** and close streaming tabs before resetting. Set `DB_AUTO_RESTORE=false` in `.env` if you want this reset to create an empty database.

```powershell
docker compose down --volumes
docker compose up -d --build --wait
npm run queue:publish
npm run sync:worker
npm run mal:connect
```

## Tests

```powershell
# Redaction and request correlation
npm run test:logging

# Requires the running Compose stack and checks all dashboard queries
npm run test:observability
npm run test:load-balancer

# Integration checks require PostgreSQL and RabbitMQ; MAL calls are simulated
npm run test:queue
npm run test:sync
npm run test:extension

# Optional real-Chrome popup check; isolated profile, no playback submissions
npm run test:extension:browser
```
