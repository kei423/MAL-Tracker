#!/bin/sh
set -eu
createdb -U tracker tracker
psql -U tracker -d tracker -v ON_ERROR_STOP=1 -f /opt/tracker/init.sql
psql -U tracker -d tracker -v ON_ERROR_STOP=1 -f /opt/tracker/track-table-requests.sql
