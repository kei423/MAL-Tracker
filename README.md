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

## Execution modifications

```powershell
# Test with one API instance directly on localhost:3000 (stops API HAProxy)
npm run api:single

# Restore three API instances and the load balancer
npm run api:balanced

# Stop RabbitMQ without stopping the API, database, or other containers
docker compose stop rabbitmq

# Start RabbitMQ alone and wait for its health check
docker compose up -d --no-deps --wait rabbitmq
```

## Shutdown

```powershell
# Graceful shutdown:
# After pressing Ctrl+C in the publisher and sync worker terminals,
# stop Compose services gracefully, preserving data
npm run shutdown

# Stop and erase Compose volumes (host backups/ remains available)
# Use only for a complete local reset.
docker compose down --volumes
```

The script creates a fresh backup, restores it to a disposable Compose project,
writes a test row after the backup, deletes only that project's volumes, and
times automatic recovery. It prints the restore time, restored row counts,
whether the data matched, and the one test write lost since the backup. It
cleans up the disposable cluster afterward. The timer includes cluster startup
until the database proxy is healthy; it does not measure API request retries.

```powershell
powershell -ExecutionPolicy Bypass -File scripts/test-backup-recovery.ps1
```

### Test a RabbitMQ outage

Keep `npm run queue:publish` and `npm run sync:worker` running in their own terminals, then stop only the broker:

```powershell
docker compose stop rabbitmq
Invoke-RestMethod http://localhost:3000/api/db/health
```

Bring back only RabbitMQ:

```powershell
docker compose up -d --no-deps --wait rabbitmq
```

## Fresh Launch Stress Test Demo

```powershell
# Install for all dependencies
npm ci

# Start the complete stack; wait for healthy services
docker compose up -d --build --wait

# Start in separate terminals and leave running
npm run queue:publish
npm run sync:worker

# Connect a MAL account. Open a browser on http://localhost:8080/ and sign in.
npm run mal:connect

# Run baseline case of adding the top 101-175 anime
npm run test:baseline -- --duration-seconds 5

# Stop RabbitMQ without stopping the API, database, or other containers
docker compose stop rabbitmq

# Run the second healthy baseline against its separate anime set (301-375)
npm run test:baseline-2 -- --duration-seconds 5

# Recover the broker; host publisher and sync worker must remain running
# You should now see the halted requests from RabbitMQ being down flooding in
docker compose up -d --no-deps --wait rabbitmq

# A separate burst of concurrent incoming API requests
npm run stress:top-100

# Shutdown the service
docker compose down --volumes
```

### Optional: clear the anime list after testing

```powershell
# Delete every anime from the last connected account's online MAL list
npm run mal:clear-list

# Clear-list deletion also pauses for 15 seconds after every 50 deletes

# Use a longer pause of five seconds between deletions
npm run mal:clear-list -- --delay-ms 5000
```
