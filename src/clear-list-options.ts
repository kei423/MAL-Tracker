export function clearListDeleteInterval(value: unknown = process.env.MAL_DELETE_INTERVAL_MS ?? 2000): number {
    const milliseconds = Number(value);
    if (!Number.isInteger(milliseconds) || milliseconds < 100 || milliseconds > 60000) {
        throw new Error("Delete interval must be an integer between 100 and 60000 milliseconds");
    }
    return milliseconds;
}

export function parseClearListArgs(args: string[], env: NodeJS.ProcessEnv = process.env) {
    let interval: unknown = env.MAL_DELETE_INTERVAL_MS ?? 2000;
    let dryRun = false, help = false;
    for (let index = 0; index < args.length; index++) {
        const flag = args[index];
        if (flag === "--dry-run") dryRun = true;
        else if (flag === "--help") help = true;
        else if (flag === "--delay-ms") {
            const value = args[++index];
            if (!value || !/^\d+$/.test(value)) throw new Error("--delay-ms requires a positive integer in milliseconds");
            interval = value;
        } else throw new Error("Use --dry-run, --delay-ms MS, or --help; account overrides are not supported.");
    }
    return { dryRun, help, deleteIntervalMs: clearListDeleteInterval(interval) };
}
