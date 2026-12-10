import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs as parseCommonArgs, readCurrentAccount } from "./stress-one-piece.mjs";

const help = `Submit 100 concurrent Tracker updates for MAL's top 100 overall anime.
Usage: npm run stress:top-100 -- [--dry-run] [--base-url http://localhost:3000]

Uses only the account last connected with npm run mal:connect.
Each update marks episode 1 watched. Existing higher progress is preserved.
The shared MAL limiter remains enabled; only local API submissions are concurrent.
--dry-run fetches the ranking and displays the plan without posting any progress.
--help shows this help without making requests.`;

export function parseTop100Args(args) {
    if (args.includes("--delay-ms")) throw new Error("This script submits all 100 requests concurrently; --delay-ms is not supported");
    return parseCommonArgs(args);
}

export async function stressTop100(options, dependencies = {}) {
    return runRankedUpdates(options, dependencies);
}

export async function runRankedUpdates(options,
    { fetcher = fetch, readAccount = readCurrentAccount, log = console.log, now = () => performance.now(), sleep = delay } = {},
    workload = { count: 100, rate: 0, durationMs: 0, prefix: "stress-top100" }) {
    const current = await readAccount();
    const request = async (path, init = {}) => {
        const response = await fetcher(options.baseUrl + path, { ...init, signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw new Error(`Tracker API returned HTTP ${response.status}`);
        return response.json();
    };
    const { accounts } = await request("/api/extension/accounts");
    const account = accounts.find(item => !item.reauthRequired && String(item.userId) === current.userId &&
        String(item.malUserId) === current.malUserId);
    if (!account) throw new Error("The last connected account is unavailable or requires authorization. Run npm run mal:connect again.");
    const userId = Number(account.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("Invalid local account ID");
    const runId = `${workload.prefix}-${randomUUID()}`;
    const rankingLimit = Math.max(100, workload.count);
    const rankingOffset = workload.rankingOffset ?? 0;
    const paging = (rankingLimit === 100 ? "" : `&limit=${rankingLimit}`) + (rankingOffset ? `&offset=${rankingOffset}` : "");
    const ranking = await request(`/api/extension/anime/ranking?userId=${userId}${paging}`, {
        headers: { "X-Request-ID": `${runId}-ranking` },
    });
    const received = Array.isArray(ranking.data) ? ranking.data.length : 0;
    const hasPaging = ranking.paging !== undefined;
    if ((hasPaging && (ranking.paging?.limit !== rankingLimit || ranking.paging?.offset !== rankingOffset)) ||
        (!hasPaging && (rankingLimit !== 100 || rankingOffset !== 0))) {
        throw new Error(`The running Tracker API does not support the requested ranking pagination (limit=${rankingLimit}, offset=${rankingOffset}; received ${received} entries). Run docker compose up -d --build --no-deps --wait tracker, then retry. No progress was submitted.`);
    }
    if (!Array.isArray(ranking.data) || received !== rankingLimit) throw new Error(`Expected exactly ${rankingLimit} ranked anime but received ${received}; no progress was submitted`);
    const rankedShows = ranking.data.map(entry => entry?.node);
    const ids = new Set();
    for (const node of rankedShows) {
        if (!Number.isSafeInteger(node?.id) || node.id <= 0 || typeof node.title !== "string" || !node.title.trim() ||
            node.title.length > 500 || !Number.isSafeInteger(node.num_episodes) || node.num_episodes < 0 || ids.has(node.id)) {
            throw new Error("Invalid or duplicate ranked anime; no progress was submitted");
        }
        ids.add(node.id);
    }
    const shows = rankedShows.slice(0, workload.count);
    log(`${options.dryRun ? "DRY RUN: " : ""}MAL account ${account.malUserId}: episode 1 of ${shows.length} ranked anime.`);
    const pacing = workload.rate ? `${workload.rate} requests/s for ${workload.durationMs / 1000}s`
        : `concurrency: ${shows.length}`;
    log(`Request-ID filter: ${runId}. Local ${pacing}. MAL pacing remains enabled.`);
    log(`Anime ranks ${rankingOffset + 1}-${rankingOffset + shows.length}. Scenario: ${workload.prefix}.`);
    if (options.dryRun) {
        shows.forEach((node, index) => log(`${index + 1}. ${node.title} (MAL ${node.id})`));
        return { runId, submitted: 0, saved: 0, skipped: 0, failed: 0 };
    }
    const started = now();
    log(`Submission window started: ${new Date().toISOString()}`);
    const submit = async (node, index) => {
        const result = await request("/api/extension/progress", {
            method: "POST", headers: { "Content-Type": "application/json", "X-Request-ID": `${runId}-${index + 1}` },
            body: JSON.stringify({ userId, malUserId: String(account.malUserId), malAnimeId: node.id,
                title: node.title, episode: 1, watchStatus: node.num_episodes === 1 ? "completed" : "watching" }),
        });
        if (typeof result.saved !== "boolean") throw new Error("Invalid progress result");
        return result.saved;
    };
    const waitUntil = async target => {
        while (target - now() > 0) await sleep(target - now());
    };
    const pending = [];
    for (const [index, node] of shows.entries()) {
        if (workload.rate) await waitUntil(started + index * 1000 / workload.rate);
        // Handle rejections immediately while later requests are being scheduled.
        // Awaiting each HTTP response here would reduce the configured arrival rate.
        pending.push(submit(node, index).then(value => ({ status: "fulfilled", value }),
            reason => ({ status: "rejected", reason })));
    }
    if (workload.durationMs) await waitUntil(started + workload.durationMs);
    const submissionDurationMs = now() - started;
    log(`Submission window ended: ${new Date().toISOString()}`);
    log(`${shows.length} requests dispatched over ${(submissionDurationMs / 1000).toFixed(2)}s; waiting for outstanding responses.`);
    const results = await Promise.all(pending);
    const summary = { runId, submitted: shows.length, submissionDurationMs,
        saved: results.filter(result => result.status === "fulfilled" && result.value).length,
        skipped: results.filter(result => result.status === "fulfilled" && !result.value).length,
        failed: results.filter(result => result.status === "rejected").length };
    log(`${shows.length} responses settled in ${((now() - started) / 1000).toFixed(2)}s: ${summary.saved} saved, ${summary.skipped} unchanged, ${summary.failed} failed.`);
    results.forEach((result, index) => {
        if (result.status === "rejected") log(`MAL ${shows[index].id}: ${result.reason.message}`);
    });
    log("Submission finished; queued MAL sync continues at the shared rate limit. Failed or timed-out submissions may already have saved; no automatic replay is performed.");
    return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const options = parseTop100Args(process.argv.slice(2));
        if (options.help) console.log(help);
        else if ((await stressTop100(options)).failed) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
