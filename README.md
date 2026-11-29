# MAL Tracker

Local anime progress tracker, browser extension, MyAnimeList sync, and API traffic dashboard.

## Quick start

Requirements: Node.js 20+, Docker Desktop, and a configured `.env` (see `.env.example`). Set `DB_PASSWORD`, `RABBITMQ_PASSWORD`, `MAL_CLIENT_ID`, `MAL_CLIENT_SECRET`, `MAL_REDIRECT_URI`, and `MAL_TOKEN_KEY`. Keep host process settings `DB_HOST=127.0.0.1`, `DB_PORT=5433`, and `RABBITMQ_HOST=127.0.0.1`.

Run from the repository directory. Docker starts three API replicas, HAProxy, three PostgreSQL nodes managed by Patroni, a three-member etcd quorum, RabbitMQ, Grafana, Loki, and Alloy. Existing volumes are preserved.

```powershell
# First install (also required for host workers and login helper)
npm ci

# Start/rebuild the complete stack; wait for healthy services
docker compose up -d --build --wait

# Start in separate terminals and leave running
npm run queue:publish
npm run sync:worker

# Optional: connect a MAL account
npm run mal:connect

# Check containers and API health
docker compose ps
Invoke-RestMethod http://localhost:3000/api/db/health

# Open an interactive PostgreSQL shell (type \q to exit)
docker compose exec pg1 psql -h db -U tracker -d tracker
```

Open the API traffic [dashboard](http://localhost:3001/d/tracker-traffic/api-traffic). The API remains at `http://localhost:3000`; RabbitMQ management is at `http://localhost:15672`.

## Run and restart commands

```powershell
# Start or restart the whole stack after code or .env changes
docker compose up -d --build --wait

# Restart one service or all API replicas (no rebuild)
docker compose restart tracker
docker compose restart

# Stop RabbitMQ without stopping the API, database, or other containers
docker compose stop rabbitmq

# Start RabbitMQ alone and wait for its health check
docker compose up -d --no-deps --wait rabbitmq

# Follow API/load-balancer logs; show logging service logs
docker compose logs -f tracker load-balancer
docker compose logs --tail 50 alloy loki grafana

# Stop services, preserving data
docker compose down

# Stop and permanently erase database, queue, dashboard, and saved log data
# Use only for a complete local reset.
docker compose down --volumes
```

Run `npm ci` once before starting the host workers or running tests. Press **Ctrl+C** to restart a host worker, then run `npm run queue:publish` or `npm run sync:worker` again. After editing `.env`, restart the relevant host workers. To restart the API after editing code or `.env`, use the Compose rebuild command above; `npm run dev` is the single-instance development option and cannot share port 3000 with HAProxy.

### Test a RabbitMQ outage

Keep `npm run queue:publish` and `npm run sync:worker` running in their own terminals, then stop only the broker:

```powershell
docker compose stop rabbitmq
Invoke-RestMethod http://localhost:3000/api/db/health
```

The API remains available. New progress requests are saved as `pending` jobs in PostgreSQL, but cannot reach MAL until the broker returns. The 10-second background MAL list import pauses for accounts with pending outgoing jobs, so it does not overwrite edits made during the outage. You can inspect pending jobs with the `/api/sync/jobs` command below. Avoid `docker compose up -d --build --wait` while testing the outage, since it starts RabbitMQ again.

Bring back only RabbitMQ:

```powershell
docker compose up -d --no-deps --wait rabbitmq
```

The publisher reconnects within about five seconds, checks **all due, unfinished** jobs in PostgreSQL, and re-requests them even if they were marked published before the broker went down. The worker then consumes them. Existing durable messages may be delivered twice; the worker checks each job ID and progress version before updating MAL. Scheduled retries still honor `next_attempt_at`. Failed or superseded jobs are not automatically retried. Once an account has no pending outgoing jobs, periodic MAL imports resume. This recovery requires the host publisher and sync worker processes to remain running; restart them with the commands in Quick start if they were stopped.

## Services

HAProxy sends traffic round-robin to three API containers. The API and load balancer bind to localhost; PostgreSQL and RabbitMQ data remain in Docker volumes. Publisher, sync worker, and `mal:connect` are host processes and use the host addresses above.

Grafana shows dedicated rows for Tracker 1–3 and PostgreSQL pg1–pg3; all six instances are visible without selecting a replica. Each PostgreSQL **table requests** count records one application read or write against a table in `db/init.sql`, including calls from the host publisher and sync worker. PostgreSQL logs identify the physical node, so health checks and Patroni operations are excluded from that count. PostgreSQL error rate and p50/p99 latency use only sessions tagged `mal-tracker-app` by the shared API/worker database pool. Health checks use a separate `mal-tracker-health` pool; Patroni, replication, and manual SQL sessions are excluded. Historical server events without the application tag are excluded too. The API database-call log remains grouped by the Tracker replica that sent each query.

On an existing database volume, install or update the safe table-request log functions before rebuilding the API or restarting host workers (rerun this after updating to purpose descriptions):

```powershell
Get-Content db/ha/track-table-requests.sql -Raw | docker compose exec -T pg1 psql -h db -U tracker -d tracker -v ON_ERROR_STOP=1
```

New database volumes install it automatically. Existing clusters also need the application name in the PostgreSQL log prefix (this reloads logging without restarting PostgreSQL):

```powershell
docker compose exec pg1 patronictl -c /etc/patroni.yaml edit-config --set "postgresql.parameters.log_line_prefix=PGLOG pid=%p app=%a sqlstate=%e" --force
```

Rebuild the API with `docker compose up -d --build --no-deps tracker`, restart host publisher/sync workers, and run `docker compose restart alloy grafana` to activate the collection and dashboard changes. New volumes use the prefix automatically. Only application clients using this repository's shared database pool emit table-request events; direct `psql` queries are outside this count.

Every application database-call log includes a plain-language `purpose`, such as `Find accounts due for MAL list sync`, `Read and lock MAL account credentials`, or `Remove progress missing from MAL list`. The database query log, PostgreSQL table-request events, and CSV export show this description. API/worker completion logs also include outcome, affected row count, and duration, so a cleanup that changes zero rows is distinguishable from an actual deletion. Descriptions use fixed labels; SQL text and parameter values stay out of the logs. Existing historical events cannot gain descriptions retroactively.

PostgreSQL node logs and CSV event rows show table requests and errors. Timing-only `db.statement` records feed latency and error-rate metrics but are hidden from those log tables. They are separate server timing events, not child requests; only `db.table_request` events contribute to the PostgreSQL request count. Adjacent log rows may come from different connections and cannot be treated as a single request trace.

The Export selected time range control downloads a CSV table with API, proxy, and PostgreSQL node events plus per-instance summaries. The PostgreSQL request-count summary uses the same table-request events as the dashboard. The health-probe filter applies to HTTP events; database metrics always exclude probes. The request-ID filter applies to API events; PostgreSQL node events do not carry API request IDs. Logs sent to Loki omit SQL text, parameter values, query strings, bodies, credentials, and authorization headers. Loki retains logs for seven days; Docker rotates API and proxy logs at 10 MB, keeping three files per container. Host publisher, sync worker, and login helper activity remain in their terminals.

## Database availability

```powershell
# Show the leader, standbys, and replication lag
docker compose exec pg1 patronictl -c /etc/patroni.yaml list

# Inspect database and election logs
docker compose logs -f db pg1 pg2 pg3 etcd-1 etcd-2 etcd-3
```

PostgreSQL has one elected primary and two streaming standbys, each with its own volume. Patroni automatically promotes a synchronized standby on primary failure; `db:5432` internally and `localhost:5433` on the host follow the primary. Commits require one synchronous standby. Writes block if no synchronized standby is available; in-flight requests can fail during promotion and must be retried by their caller.

This survives a PostgreSQL process/container failure. All containers still share one Docker host, and the `db` router, API load balancer, and RabbitMQ remain single instances. Separate hosts and redundant routing are required for host-level availability. Replicas do not replace backups. See [database HA operations](db/ha/README.md) for migration, backup, and recovery details.

## Database and local API

On a fresh cluster, Patroni applies `db/init.sql` automatically. The `db` service routes writes to the elected primary; `pg1`, `pg2`, and `pg3` store the data. Admin commands below run from `pg1` through `db`; use another healthy PostgreSQL node if `pg1` is stopped. To apply it manually to an existing volume:

```powershell
Get-Content db/init.sql -Raw | docker compose exec -T pg1 psql -h db -U tracker -d tracker -v ON_ERROR_STOP=1
```

Older databases may need migrations `db/migrations/001-rabbitmq.sql` through `004-mal-list-import.sql`; apply any missing migration with:

```powershell
Get-Content db/migrations/001-rabbitmq.sql -Raw | docker compose exec -T pg1 psql -h db -U tracker -d tracker -v ON_ERROR_STOP=1
```

Replace `001-rabbitmq.sql` with each missing migration, in numeric order. These migrations preserve existing data and are safe to rerun. All endpoints use the load-balanced `http://localhost:3000` address.

Create local progress for testing (replace the example MAL account ID as needed):

```powershell
$user = Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/users -ContentType application/json -Body '{"malUserId":22773044}'
$body = @{ userId = [long]$user.userId; malAnimeId = 5114; title = 'Fullmetal Alchemist: Brotherhood'; episode = 1; watchStatus = 'watching' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/progress -ContentType application/json -Body $body
```

## MyAnimeList account and sync

Set MAL API credentials and the exact registered redirect URI in `.env`. The local default is `http://localhost:8080/`; the trailing slash must match MAL's app configuration. Generate `MAL_TOKEN_KEY` once with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Keep the key: changing it requires reconnecting accounts.

Connect with `npm run mal:connect`, open its printed URL, and authorize MAL. The helper saves encrypted tokens and imports the account's anime list. Keep `npm run queue:publish` and `npm run sync:worker` running. The worker sends progress updates to MAL and imports list changes about every 10 seconds (`MAL_LIST_SYNC_INTERVAL_SECONDS`). MAL is authoritative on successful imports: remote changes replace local progress and unsent sync jobs can become `superseded`.

Inspect jobs (replace `1` with your local user ID):

```powershell
Invoke-RestMethod 'http://localhost:3000/api/sync/jobs?userId=1' | Select-Object -ExpandProperty jobs | Format-Table id, episode, state, attempts, last_error
```

RabbitMQ stores its configured credentials in its data volume. If you change `RABBITMQ_PASSWORD` later and see `403 ACCESS_REFUSED`, update the existing user (replace the quoted placeholder with the value from `.env`), then restart the host workers:

```powershell
docker compose exec rabbitmq rabbitmqctl change_password tracker 'your-current-RABBITMQ-PASSWORD'
```

## Browser extension

Load the repository folder as an unpacked extension in Chrome/Edge at `chrome://extensions` or `edge://extensions`. Open a supported AniKoto watch page and the extension popup, choose the connected account, and approve updates. It detects anime automatically and submits progress at 90% playback. Check the popup for queued, synced, failed, or superseded status. Re-select the account after a database reset.

## Reset all local data

**This permanently deletes local database users/tokens/progress, queued jobs, Grafana settings, and retained logs. Your online MAL list is unchanged.** Stop host workers with **Ctrl+C** and close streaming tabs before resetting. To also clear extension state, run in the extension service worker DevTools console (not PowerShell), then reload it:

```javascript
await chrome.storage.local.clear();
await chrome.alarms.clearAll();
```

Reset and recreate the stack:

```powershell
docker compose down --volumes
docker compose up -d --build --wait
npm run queue:publish
npm run sync:worker
npm run mal:connect
```

Each worker/login command runs in its own terminal. Log in again and reapprove the account in the extension.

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

Extension browser testing uses the installed Chrome on Windows; set `CHROME_PATH` if it is elsewhere. Tests use simulated MAL responses and do not modify a real MAL list. `docker compose down --volumes` clears test logs stored in Loki too.
