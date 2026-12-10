// Only fixed descriptions leave the process. Never copy SQL, values, or errors
// into the purpose field, even when a new query has no specific description.
const purposes: [RegExp, string][] = [
    [/^BEGIN\b/i, "Start database transaction"],
    [/^COMMIT\b/i, "Commit database transaction"],
    [/^ROLLBACK\b/i, "Roll back database transaction"],
    [/pg_try_advisory_lock\(/i, "Prevent concurrent MAL list imports"],
    [/pg_advisory_unlock\(/i, "Release MAL list import lock"],
    [/pg_advisory_xact_lock\(/i, "Serialize concurrent progress changes"],
    [/^SELECT clock_timestamp\(/i, "Read database time for list snapshot"],
    [/^SELECT user_id FROM mal_accounts\b/i, "Find accounts due for MAL list sync"],
    [/^UPDATE mal_accounts SET list_sync_next_attempt_at = LEAST\b/i, "Initialize MAL list sync schedules"],
    [/^SELECT \* FROM mal_accounts\b.*FOR UPDATE/i, "Read and lock MAL account credentials"],
    [/^SELECT list_sync_generation FROM mal_accounts\b/i, "Read account sync generation"],
    [/^SELECT 1 FROM sync_jobs\b/i, "Check pending jobs before merging MAL list"],
    [/^SELECT .*FROM sync_jobs\b.*FOR UPDATE SKIP LOCKED/i, "Find and lock a pending job to publish"],
    [/^UPDATE sync_jobs SET published_at = NULL.*state = 'pending'/i, "Requeue unfinished jobs after broker reconnect"],
    [/^UPDATE sync_jobs SET published_at = NULL/i, "Reschedule an early sync job delivery"],
    [/^UPDATE sync_jobs SET published_at = now\(/i, "Record sync job publication"],
    [/^UPDATE sync_jobs SET state = 'superseded'.*Cancelled by anime list clear command/i, "Cancel queued updates before clearing anime list"],
    [/^UPDATE sync_jobs SET state = 'superseded'.*Superseded by MAL list import/i, "Supersede outdated jobs before MAL list merge"],
    [/^UPDATE sync_jobs SET state = 'superseded'/i, "Discard job superseded by newer progress"],
    [/^UPDATE sync_jobs SET state = 'synced'/i, "Record successful MAL progress sync"],
    [/^UPDATE sync_jobs SET state = \$2/i, "Record sync failure and schedule retry"],
    [/^SELECT user_id, mal_anime_id FROM sync_jobs\b/i, "Read sync job account and anime"],
    [/^SELECT \* FROM sync_jobs\b/i, "Read and lock sync job state"],
    [/^SELECT .*FROM sync_jobs\b/i, "Read sync job history"],
    [/^SELECT version FROM progress\b/i, "Check saved progress version before MAL update"],
    [/^SELECT u\.mal_user_id, a\.reauth_required FROM users u JOIN mal_accounts\b/i, "Verify connected MAL account identity"],
    [/^SELECT .*FROM mal_accounts.*JOIN users|^SELECT .*FROM users.*JOIN mal_accounts/i, "List connected MAL accounts"],
    [/^SELECT list_synced_at.*FROM mal_accounts\b/i, "Read MAL list sync status"],
    [/^SELECT .*FROM mal_list_entries\b/i, "Read cached MAL anime list"],
    [/^INSERT INTO mal_accounts\b/i, "Save encrypted MAL credentials and schedule sync"],
    [/^UPDATE mal_accounts SET reauth_required/i, "Mark MAL account as requiring authorization"],
    [/^UPDATE mal_accounts SET list_sync_error/i, "Record list import failure and schedule retry"],
    [/^UPDATE mal_accounts SET list_synced_at/i, "Record successful list sync and schedule next run"],
    [/^INSERT INTO users\b/i, "Create or find local MAL user"],
    [/^INSERT INTO anime\b/i, "Merge anime metadata"],
    [/^INSERT INTO mal_list_entries\b/i, "Merge MAL list entry"],
    [/^INSERT INTO progress\b.*IS DISTINCT FROM/i, "Merge changed progress from MAL list"],
    [/^INSERT INTO progress\b/i, "Save watched episode progress"],
    [/^INSERT INTO sync_jobs\b/i, "Create outgoing MAL sync job"],
    [/^DELETE FROM mal_list_entries\b.*AND mal_anime_id/i, "Remove deleted anime from local list cache"],
    [/^DELETE FROM progress\b.*AND mal_anime_id/i, "Remove local progress for deleted anime"],
    [/^DELETE FROM mal_list_entries WHERE user_id = \$1$/i, "Clear account anime list cache"],
    [/^DELETE FROM progress WHERE user_id = \$1$/i, "Clear account watched progress"],
    [/^DELETE FROM mal_list_entries\b/i, "Remove entries missing from MAL list"],
    [/^DELETE FROM progress\b/i, "Remove progress missing from MAL list"],
];

const tableNames: Record<string, string> = {
    users: "user", anime: "anime", progress: "progress", sync_jobs: "sync job",
    mal_accounts: "MAL account", transactions: "transaction", mal_list_entries: "MAL list entry",
};
const verbs: Record<string, string> = {
    SELECT: "Read", INSERT: "Insert", UPDATE: "Update", DELETE: "Delete",
    TRUNCATE: "Clear", MERGE: "Merge", CREATE: "Create", ALTER: "Alter",
};

export function databasePurpose(statement: string, operation: string, table: string | null): string {
    const sql = statement.trim().replace(/\s+/g, " ");
    const match = purposes.find(([pattern]) => pattern.test(sql));
    return match?.[1] ?? (table && tableNames[table]
        ? `${verbs[operation] ?? "Access"} ${tableNames[table]} records` : "Execute application database call");
}
