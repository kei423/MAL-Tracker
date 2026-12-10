import type { Pool } from "pg";
import { MalClient, MalError } from "./mal.js";
import { listSyncIntervalSeconds } from "./mal-list.js";
import { setTimeout as delay } from "node:timers/promises";
import { clearListDeleteInterval } from "./clear-list-options.js";
import { malRequestChunkPauseMs, malRequestChunkSize } from "./mal-rate-limit.js";

export async function clearAnimeList(pool: Pool, account: { userId: string; malUserId: string },
    mal = new MalClient(), options: { dryRun?: boolean; log?: (message: string) => void;
        deleteIntervalMs?: number; sleep?: (milliseconds: number) => Promise<void> } = {}) {
    const log = options.log ?? console.log;
    const deleteIntervalMs = clearListDeleteInterval(options.deleteIntervalMs);
    const sleep = options.sleep ?? delay;
    const client = await pool.connect();
    const locks: string[] = [];
    let deleted = 0, total = 0, broken = false;
    const transaction = async <T>(action: () => Promise<T>): Promise<T> => {
        await client.query("BEGIN");
        try {
            const result = await action();
            await client.query("COMMIT");
            return result;
        } catch (error) {
            // A rejected MAL request can follow a successful token rotation.
            try { await client.query(error instanceof MalError ? "COMMIT" : "ROLLBACK"); }
            catch { try { await client.query("ROLLBACK"); } catch { broken = true; } }
            throw error;
        }
    };
    try {
        // Same lock order and keys as list imports and progress updates. Session
        // locks span remote deletes while individual token transactions commit.
        for (const key of [`mal-list:${account.userId}`, `mal-user:${account.userId}`]) {
            const { rows: [lock] } = await client.query<{ locked: boolean }>(
                "SELECT pg_try_advisory_lock(hashtextextended(current_schema() || ':' || $1, 0)) AS locked", [key]);
            if (!lock.locked) throw new Error("This account is busy syncing or saving progress. Retry when it is idle.");
            locks.push(key);
        }
        const { rows: [identity] } = await client.query<{ mal_user_id: string; reauth_required: boolean }>(
            `SELECT u.mal_user_id, a.reauth_required FROM users u
             JOIN mal_accounts a ON a.user_id = u.id WHERE u.id = $1`, [account.userId]);
        if (!identity || String(identity.mal_user_id) !== account.malUserId || identity.reauth_required) {
            throw new Error("The last connected account no longer matches or requires authorization. Run npm run mal:connect again.");
        }
        const entries = await transaction(() => mal.fetchAnimeList(client, account.userId));
        total = entries.length;
        log(`${options.dryRun ? "DRY RUN: " : ""}MAL account ${account.malUserId}: ${total} anime list entries.`);
        log(`Pause between deletes: ${deleteIntervalMs} ms; pause after every ${malRequestChunkSize} deletes: ${malRequestChunkPauseMs} ms. Shared MAL pacing remains enabled.`);
        if (options.dryRun) {
            entries.forEach(entry => log(`${entry.node.id}: ${entry.node.title}`));
            return { total, deleted: 0, dryRun: true };
        }
        // Commit cancellation before deleting remotely. A later HTTP failure
        // must not revive queued jobs for entries already removed from MAL.
        await transaction(() => client.query(
            `UPDATE sync_jobs SET state = 'superseded', last_error = 'Cancelled by anime list clear command'
             WHERE user_id = $1 AND state IN ('pending', 'failed')`, [account.userId]));

        for (const entry of entries) {
            // Pause after the previous deletion has committed, outside the next
            // token transaction. The shared limiter can impose a longer wait.
            if (deleted > 0) {
                const pause = deleted % malRequestChunkSize === 0
                    ? Math.max(deleteIntervalMs, malRequestChunkPauseMs) : deleteIntervalMs;
                await sleep(pause);
            }
            await transaction(async () => {
                await mal.request(client, account.userId, `/v2/anime/${entry.node.id}/my_list_status`, { method: "DELETE" });
                deleted++;
                await client.query("DELETE FROM mal_list_entries WHERE user_id = $1 AND mal_anime_id = $2", [account.userId, entry.node.id]);
                await client.query("DELETE FROM progress WHERE user_id = $1 AND mal_anime_id = $2", [account.userId, entry.node.id]);
            });
            log(`${deleted}/${total} removed: ${entry.node.title} (MAL ${entry.node.id})`);
        }
        const remaining = await transaction(() => mal.fetchAnimeList(client, account.userId));
        if (remaining.length) throw new Error(`${remaining.length} entries remain on MAL. The list may have changed during deletion; rerun to finish.`);
        await transaction(async () => {
            // Also clear locally queued titles which never reached MAL.
            await client.query("DELETE FROM mal_list_entries WHERE user_id = $1", [account.userId]);
            await client.query("DELETE FROM progress WHERE user_id = $1", [account.userId]);
            await client.query(
                `UPDATE mal_accounts SET list_sync_generation = list_sync_generation + 1,
                     list_synced_at = now(), list_sync_error = NULL, list_sync_attempts = 0,
                     list_sync_next_attempt_at = now() + $2 * interval '1 second' WHERE user_id = $1`,
                [account.userId, listSyncIntervalSeconds()]);
        });
        log(`Finished: ${deleted} anime removed. MAL list and local progress are empty.`);
        return { total, deleted, dryRun: false };
    } catch (error) {
        const message = error instanceof MalError || (error instanceof Error && !('code' in error))
            ? error.message : "Database operation failed";
        throw new Error(`List clear stopped: ${message} Removed ${deleted}/${total} remote entries. Earlier deletions cannot be rolled back.`);
    } finally {
        for (const key of locks.reverse()) {
            try {
                await client.query("SELECT pg_advisory_unlock(hashtextextended(current_schema() || ':' || $1, 0))", [key]);
            } catch { broken = true; }
        }
        client.release(broken);
    }
}
