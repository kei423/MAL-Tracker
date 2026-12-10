#!/bin/sh
set -eu

# Dump immediately on startup and one hour after each successful dump. Keep failed or
# interrupted dumps out of the set of usable recovery points.
mkdir -p /backups
while :; do
    timestamp=$(date -u +%Y%m%dT%H%M%SZ)
    destination="/backups/tracker-${timestamp}.dump"
    temporary=$(mktemp /backups/.tracker-XXXXXX)
    if pg_dump --format=custom --file="$temporary" && pg_restore --list "$temporary" >/dev/null; then
        # Patroni's bootstrap hook runs as postgres in a separate container.
        chmod 0644 "$temporary"
        mv "$temporary" "$destination"
        echo "Database backup saved to $destination"
        sleep 3600
    else
        rm -f "$temporary"
        echo "Database backup failed; retrying in 60 seconds" >&2
        sleep 60
    fi
done
