import { pathToFileURL } from "node:url";
import { parseBaselineArgs } from "./baseline.mjs";
import { runRankedUpdates } from "./stress-top-100.mjs";

export const parseOutageArgs = args => parseBaselineArgs(args, 5);

export function runOutage(options, dependencies = {}) {
    const seconds = options.durationSeconds ?? 5;
    return runRankedUpdates(options, dependencies, { count: 15 * seconds, rate: 15,
        durationMs: seconds * 1000, prefix: "outage", rankingOffset: 600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const options = parseOutageArgs(process.argv.slice(2));
        if (options.help) {
            console.log(`Usage: npm run test:outage -- [--duration-seconds 5] [--dry-run] [--base-url http://localhost:3000]
Submits 15 requests/s for 5 seconds (75 updates) by default, using anime ranks starting at 601.
Stop RabbitMQ with the existing Docker command before running, then restart it to show recovery.
This script does not stop or start services or verify broker state. It schedules steady traffic, not a burst.
Only the last connected account is used; MAL pacing stays enabled. Duration may be 1 to 30 seconds.
Requests carry an outage-... ID prefix; background replay does not create new incoming HTTP requests.`);
        } else {
            console.log("OUTAGE WORKLOAD: stop RabbitMQ beforehand; this command does not change broker state.");
            if ((await runOutage(options)).failed) process.exitCode = 1;
        }
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
