import { pathToFileURL } from "node:url";
import { parseBaselineArgs } from "./baseline.mjs";
import { runRankedUpdates } from "./stress-top-100.mjs";

const help = `Submit 150 Tracker progress updates at 15 requests per second over 10 seconds by default.
Usage: npm run test:baseline-2 -- [--duration-seconds 10] [--dry-run] [--base-url http://localhost:3000]

Uses the account most recently connected with npm run mal:connect.
Fetches anime ranks 301-450, a set reserved for this baseline workload.
MAL pacing remains enabled. Existing progress may cause updates to be skipped.
--duration-seconds accepts 1 to 30 seconds, with a fixed rate of 15 requests/s.
--dry-run displays the workload without posting progress.
--help displays this help without making requests.`;

export function runBaseline2(options, dependencies = {}) {
    const seconds = options.durationSeconds ?? 10;
    return runRankedUpdates(options, dependencies, { count: 15 * seconds, rate: 15,
        durationMs: seconds * 1000, prefix: "baseline-2", rankingOffset: 300 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const options = parseBaselineArgs(process.argv.slice(2));
        if (options.help) console.log(help);
        else if ((await runBaseline2(options)).failed) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
