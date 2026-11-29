import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";

const help = `Submit One Piece episodes 1 through 500 through the Tracker API.

Usage: npm run stress:one-piece -- [options]
  --base-url URL     Tracker API address (default http://localhost:3000)
  --delay-ms MS      Delay between updates (default 0)
  --dry-run          Show the selected account and plan without posting updates
  --help            Show this help

Running this writes real progress and queues MAL sync jobs. Use a test account.
Only the account most recently connected with npm run mal:connect is used.
Existing higher progress is preserved by the API; repeat runs may save no updates.`;

export function parseArgs(args) {
    const options = { baseUrl: "http://localhost:3000", delayMs: 0, dryRun: false, help: false };
    for (let index = 0; index < args.length; index++) {
        const flag = args[index];
        if (flag === "--dry-run") { options.dryRun = true; continue; }
        if (flag === "--help") { options.help = true; continue; }
        if (!["--base-url", "--delay-ms"].includes(flag)) throw new Error(`Unknown option: ${flag}`);
        const value = args[++index];
        if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
        if (flag === "--delay-ms") {
            if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 60000) {
                throw new Error("--delay-ms must be an integer between 0 and 60000");
            }
            options.delayMs = Number(value);
        } else {
            const url = new URL(value);
            if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
                throw new Error("--base-url must be an HTTP or HTTPS origin without credentials");
            }
            options.baseUrl = url.origin;
        }
    }
    return options;
}

export async function readCurrentAccount(source = new URL("../.mal-tracker/current-account.json", import.meta.url)) {
    let account;
    try { account = JSON.parse(await readFile(source, "utf8")); }
    catch { throw new Error("No valid current account. Run npm run mal:connect successfully before running this script."); }
    if (account?.version !== 1 || typeof account.userId !== "string" || !/^[1-9]\d*$/.test(account.userId) ||
        !Number.isSafeInteger(Number(account.userId)) || typeof account.malUserId !== "string" || !/^[1-9]\d*$/.test(account.malUserId)) {
        throw new Error("Invalid current account. Run npm run mal:connect again.");
    }
    return account;
}

export async function stressOnePiece(options, { fetcher = fetch, log = console.log, readAccount = readCurrentAccount } = {}) {
    const current = await readAccount();
    async function request(path, init = {}) {
        const response = await fetcher(options.baseUrl + path, { ...init, signal: AbortSignal.timeout(20000) });
        if (!response.ok) throw new Error(`Tracker API returned HTTP ${response.status}`);
        return response.json();
    }

    const { accounts } = await request("/api/extension/accounts");
    const account = accounts.find(account => !account.reauthRequired &&
        String(account.userId) === current.userId && String(account.malUserId) === current.malUserId);
    if (!account) {
        throw new Error("The most recently connected account is unavailable or requires authorization. Run npm run mal:connect again.");
    }
    const userId = Number(account.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("Account ID cannot be represented by the progress API");
    const runId = `stress-one-piece-${randomUUID()}`;
    log(`${options.dryRun ? "DRY RUN: " : ""}MAL account ${account.malUserId} (local user ${userId}): One Piece episodes 1-500, status watching.`);
    log(`API: ${options.baseUrl}; delay: ${options.delayMs} ms. Request-ID filter: ${runId}`);
    if (options.dryRun) return { runId, submitted: 0, saved: 0, skipped: 0 };

    let saved = 0, skipped = 0;
    const started = performance.now();
    // Await each response so increasing episodes commit in order. Concurrent
    // submissions can supersede earlier episodes and create fewer sync jobs.
    for (let episode = 1; episode <= 500; episode++) {
        try {
            const result = await request("/api/extension/progress", {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Request-ID": `${runId}-${episode}` },
                body: JSON.stringify({ userId, malUserId: String(account.malUserId),
                    malAnimeId: 21, title: "One Piece", episode, watchStatus: "watching" }),
            });
            if (typeof result.saved !== "boolean") throw new Error("Tracker API returned an invalid progress result");
            if (result.saved) saved++; else skipped++;
        } catch (error) {
            throw new Error(`Stopped at episode ${episode}: ${error.message}. ${saved} earlier updates saved, ${skipped} skipped. Earlier updates remain queued or synced; an interrupted request may also have saved.`);
        }
        if (episode % 50 === 0) log(`${episode}/500 submitted; ${saved} saved, ${skipped} already recorded or older.`);
        if (options.delayMs && episode < 500) await delay(options.delayMs);
    }
    log(`Finished in ${((performance.now() - started) / 1000).toFixed(2)} seconds. API submission is complete; queued MAL sync may still be running.`);
    return { runId, submitted: 500, saved, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const options = parseArgs(process.argv.slice(2));
        if (options.help) console.log(help);
        else await stressOnePiece(options);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
