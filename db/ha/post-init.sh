#!/bin/sh
set -eu
createdb -U tracker tracker

if [ "${DB_AUTO_RESTORE:-false}" = "true" ]; then
    # Names use UTC timestamps, so lexical order selects the newest completed
    # dump. The backup writer exposes only fully validated .dump files.
    latest=$(find /backups -maxdepth 1 -type f -name 'tracker-????????T??????Z.dump' -print | LC_ALL=C sort | tail -n 1)
    if [ -n "$latest" ]; then
        echo "Restoring database from $latest"
        pg_restore --list "$latest" >/dev/null
        pg_restore --exit-on-error --no-owner --no-privileges -U tracker -d tracker "$latest"
        echo "Database restore completed from $latest"
        exit 0
    fi
    echo "Automatic restore requested but no completed backup was found" >&2
    exit 1
fi

psql -U tracker -d tracker -v ON_ERROR_STOP=1 -f /opt/tracker/init.sql
psql -U tracker -d tracker -v ON_ERROR_STOP=1 -f /opt/tracker/track-table-requests.sql
