import assert from "node:assert/strict";
import test from "node:test";

const baseUrl = "http://127.0.0.1:3000";

test("load balancer routes database health checks across three API replicas", async () => {
    const upstreams = new Set();
    // Sequential requests make this useful even with HTTP keep-alive reuse.
    for (let request = 0; request < 30; request++) {
        const response = await fetch(`${baseUrl}/api/db/health`, {
            signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { database: "ok" });
        const upstream = response.headers.get("x-tracker-upstream");
        assert.ok(upstream, "Expected the load balancer's X-Tracker-Upstream header");
        assert.match(upstream, /^[\d.]+:3000$/, "Expected one healthy upstream per request");
        upstreams.add(upstream);
    }
    assert.equal(upstreams.size, 3, `Expected three replicas, received: ${[...upstreams]}`);
});

test("load balancer forwards concurrent POST bodies and preserves API validation", async () => {
    // Invalid user IDs exercise POST routing without creating database rows or MAL jobs.
    const responses = await Promise.all(Array.from({ length: 12 }, async () => {
        const response = await fetch(`${baseUrl}/api/users`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ malUserId: -1 }),
            signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 400);
        assert.ok(response.headers.get("x-tracker-upstream"));
        assert.deepEqual(await response.json(), { error: "malUserId must be a positive integer" });
        return response;
    }));
    assert.equal(responses.length, 12);
});
