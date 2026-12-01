import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTop100Args, stressTop100 } from "../scripts/stress-top-100.mjs";
import { parseTop200Args, stressTop200 } from "../scripts/stress-top-200.mjs";

const account = { userId: "7", malUserId: "1001", reauthRequired: false };
const ranking = () => ({ data: Array.from({ length: 100 }, (_, index) => ({
    node: { id: index + 1, title: `Show ${index + 1}`, num_episodes: index === 0 ? 1 : 12 },
})) });
const deps = { log() {}, readAccount: async () => ({ userId: "7", malUserId: "1001" }) };

test("launches all 100 local submissions concurrently and accounts for every result", async () => {
    const posts = [], pending = [], requestIds = new Set();
    const result = await stressTop100(parseTop100Args([]), { ...deps, async fetcher(url, init) {
        assert.equal(new URL(url).origin, "http://localhost:3000");
        if (url.endsWith("/accounts")) return Response.json({ accounts: [account] });
        if (url.includes("/anime/ranking")) return Response.json(ranking());
        assert.ok(url.endsWith("/api/extension/progress"));
        assert.equal(init.method, "POST");
        const body = JSON.parse(init.body);
        assert.equal(body.userId, 7);
        assert.equal(body.malUserId, "1001");
        assert.equal(body.episode, 1);
        assert.equal(body.watchStatus, body.malAnimeId === 1 ? "completed" : "watching");
        assert.match(init.headers["X-Request-ID"], /^[a-zA-Z0-9_-]{1,64}$/);
        requestIds.add(init.headers["X-Request-ID"]);
        posts.push(body);
        await new Promise(resolve => {
            pending.push(resolve);
            if (pending.length === 100) pending.forEach(release => release());
        });
        return body.malAnimeId === 2 ? Response.json({}, { status: 503 })
            : Response.json({ saved: body.malAnimeId !== 3 });
    } });
    assert.equal(posts.length, 100);
    assert.equal(new Set(posts.map(body => body.malAnimeId)).size, 100);
    assert.equal(requestIds.size, 100);
    assert.equal(result.saved, 98);
    assert.equal(result.skipped, 1);
    assert.equal(result.failed, 1);
});

test("top-200 workload submits episode 1 for ranks 1 through 200", async () => {
    const posts = [];
    const result = await stressTop200(parseTop200Args([]), { ...deps, async fetcher(url, init) {
        if (url.endsWith("/accounts")) return Response.json({ accounts: [account] });
        if (url.includes("/anime/ranking")) {
            return Response.json({ data: Array.from({ length: 200 }, (_, index) => ({
                node: { id: index + 1, title: `Show ${index + 1}`, num_episodes: 12 },
            })), paging: { limit: 200, offset: 0 } });
        }
        posts.push(JSON.parse(init.body));
        return Response.json({ saved: true });
    } });
    assert.equal(posts.length, 200);
    assert.deepEqual(posts.map(post => post.malAnimeId).sort((a, b) => a - b),
        Array.from({ length: 200 }, (_, index) => index + 1));
    assert.equal(result.submitted, 200);
    assert.equal(result.saved, 200);
});

test("dry run fetches ranking but never submits progress", async () => {
    let reads = 0;
    const result = await stressTop100(parseTop100Args(["--dry-run"]), { ...deps, async fetcher(url, init) {
        assert.notEqual(init.method, "POST");
        reads++;
        return Response.json(url.endsWith("/accounts") ? { accounts: [account] } : ranking());
    } });
    assert.equal(reads, 2);
    assert.equal(result.submitted, 0);
});

test("validates all ranking entries before submitting any progress", async () => {
    for (const invalid of [{ data: ranking().data.slice(1) },
        { data: [...ranking().data.slice(1), ranking().data[1]] },
        { data: ranking().data.map((entry, index) => index ? entry : { node: { ...entry.node, title: "" } }) }]) {
        await assert.rejects(stressTop100(parseTop100Args([]), { ...deps, async fetcher(url, init) {
            assert.notEqual(init.method, "POST");
            return Response.json(url.endsWith("/accounts") ? { accounts: [account] } : invalid);
        } }), /no progress was submitted/);
    }
});

test("does not substitute another connected account for the current one", async () => {
    let calls = 0;
    await assert.rejects(stressTop100(parseTop100Args([]), { ...deps, async fetcher(url) {
        calls++;
        assert.ok(url.endsWith("/accounts"));
        return Response.json({ accounts: [{ ...account, malUserId: "2002" }] });
    } }), /last connected account is unavailable/);
    assert.equal(calls, 1);
    assert.throws(() => parseTop100Args(["--user-id", "8"]), /Unknown option/);
    assert.throws(() => parseTop100Args(["--delay-ms", "100"]), /not supported/);
});
