import { pathToFileURL } from "node:url";
import { parseArgs } from "./stress-one-piece.mjs";
import { runRankedUpdates } from "./stress-top-100.mjs";

const help = `Submit 150 Tracker progress updates at 15 requests per second over 10 seconds by default.
Usage: npm run test:baseline -- [--duration-seconds 10] [--dry-run] [--base-url http://localhost:3000]

Uses the account most recently connected with npm run mal:connect.
Fetches the ranking before timing, using ranks starting at 101 so the top-100 burst uses different titles.
MAL pacing remains enabled. Existing progress may cause updates to be skipped.
--duration-seconds accepts 1 to 30 seconds, with a fixed rate of 15 requests/s.
Use npm run test:outage for a separately labelled RabbitMQ outage workload.
--dry-run displays the workload without posting progress.
--help displays this help without making requests.`;

export function parseBaselineArgs(args, defaultDuration = 10) {
    let durationSeconds = defaultDuration;
    const remaining = [];
    for (let index = 0; index < args.length; index++) {
        if (args[index] === "--duration-seconds") {
            const value = args[++index];
            if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 30) {
                throw new Error("--duration-seconds must be an integer between 1 and 30");
            }
            durationSeconds = Number(value);
        } else remaining.push(args[index]);
    }
    if (remaining.includes("--delay-ms")) throw new Error("Pacing is fixed at 15 requests/s; --delay-ms is not supported");
    return { ...parseArgs(remaining), durationSeconds };
}

export function runBaseline(options, dependencies = {}) {
    const seconds = options.durationSeconds ?? 10;
    return runRankedUpdates(options, dependencies, { count: 15 * seconds, rate: 15,
        durationMs: seconds * 1000, prefix: "baseline", rankingOffset: 100 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const options = parseBaselineArgs(process.argv.slice(2));
        if (options.help) console.log(help);
        else if ((await runBaseline(options)).failed) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
