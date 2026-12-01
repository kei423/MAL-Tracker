import { pathToFileURL } from "node:url";
import { parseTop100Args, runRankedUpdates } from "./stress-top-100.mjs";

const help = `Submit 200 concurrent Tracker updates for MAL's top 200 overall anime.
Usage: npm run stress:top-200 -- [--dry-run] [--base-url http://localhost:3000]

Uses only the account last connected with npm run mal:connect.
Each update marks episode 1 watched. Existing higher progress is preserved.
The shared MAL limiter remains enabled; only local API submissions are concurrent.
--dry-run fetches the ranking and displays the plan without posting any progress.
--help shows this help without making requests.`;

export function parseTop200Args(args) {
    return parseTop100Args(args);
}

export async function stressTop200(options, dependencies = {}) {
    return runRankedUpdates(options, dependencies,
        { count: 200, rate: 0, durationMs: 0, prefix: "stress-top200" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const options = parseTop200Args(process.argv.slice(2));
        if (options.help) console.log(help);
        else if ((await stressTop200(options)).failed) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
