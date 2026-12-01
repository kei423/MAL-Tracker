import { pool, malRatePool } from "./db.js";
import { readCurrentAccount } from "./current-account.js";
import { clearAnimeList } from "./clear-anime-list.js";
import { parseClearListArgs } from "./clear-list-options.js";

const args = process.argv.slice(2);
try {
    const options = parseClearListArgs(args);
    if (options.help) {
        console.log(`Usage: npm run mal:clear-list -- [--dry-run] [--delay-ms MS]
Removes EVERY anime from the online MAL list of the account last connected with npm run mal:connect.
Also clears that account's local progress/cache and cancels pending sync jobs.
Historical jobs and sync history are preserved. MAL request pacing remains active.
Deletes also pause 2000 ms between entries by default (MAL_DELETE_INTERVAL_MS), with a 15000 ms pause after each 50 deletes.
--delay-ms MS overrides that deletion pause for this run (100 to 60000 ms).
--dry-run lists the entries without deleting or cancelling anything.
Pause playback and stop stress scripts before running so new updates do not add titles back.`);
    } else {
        await clearAnimeList(pool, await readCurrentAccount(), undefined, options);
    }
} catch (error) {
    console.error(error instanceof Error ? error.message : "List clear failed");
    process.exitCode = 1;
} finally {
    await Promise.all([pool.end(), malRatePool.end()]);
}
