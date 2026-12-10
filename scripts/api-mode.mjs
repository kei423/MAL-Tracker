import { spawnSync } from "node:child_process";

const mode = process.argv[2];
if (mode !== "single" && mode !== "balanced") {
    console.error("Usage: node scripts/api-mode.mjs <single|balanced>");
    process.exit(2);
}

function compose(args, single = false) {
    const files = ["--file", "compose.yaml"];
    if (single) files.push("--file", "compose.single.yaml");

    const result = spawnSync("docker", ["compose", ...files, ...args], { stdio: "inherit" });
    if (result.error) {
        console.error(`Unable to run Docker Compose: ${result.error.message}`);
        process.exit(1);
    }
    if (result.status !== 0) process.exit(result.status ?? 1);
}

if (mode === "single") {
    compose(["stop", "load-balancer"]);
    compose(["up", "-d", "--no-deps", "--wait", "tracker"], true);
    console.log("Single API instance is available at http://localhost:3000");
} else {
    compose(["up", "-d", "--no-deps", "--wait", "tracker"]);
    compose(["up", "-d", "--no-deps", "--wait", "load-balancer"]);
    console.log("Three API instances are available through HAProxy at http://localhost:3000");
}
