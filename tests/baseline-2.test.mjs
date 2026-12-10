import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBaselineArgs } from "../scripts/baseline.mjs";
import { runBaseline2 } from "../scripts/baseline-2.mjs";

const account = { userId: "7", malUserId: "1001", reauthRequired: false };
const rankingFor = url => {
    const params = new URL(url).searchParams;
    const count = Number(params.get("limit") ?? 100), offset = Number(params.get("offset") ?? 0);
    return { paging: { limit: count, offset }, data: Array.from({ length: count }, (_, index) => ({
        node: { id: offset + index + 1, title: `Show ${offset + index + 1}`, num_episodes: 12 },
    })) };
};

test("baseline-2 uses ranks 301-450 with the fixed baseline pacing", async () => {
    let clock = 0;
    const posts = [];
    const result = await runBaseline2(parseBaselineArgs(["--duration-seconds", "1"]), {
        readAccount: async () => ({ userId: "7", malUserId: "1001" }),
        now: () => clock,
        sleep: async ms => { clock += ms; },
        log() {},
        async fetcher(url, init) {
            if (url.endsWith("/accounts")) return Response.json({ accounts: [account] });
            if (url.includes("/anime/ranking")) {
                const params = new URL(url).searchParams;
                assert.equal(params.get("limit"), null);
                assert.equal(params.get("offset"), "300");
                return Response.json(rankingFor(url));
            }
            assert.match(init.headers["X-Request-ID"], /^baseline-2-/);
            posts.push(JSON.parse(init.body));
            return Response.json({ saved: true });
        },
    });

    assert.equal(posts.length, 15);
    assert.equal(posts[0].malAnimeId, 301);
    assert.equal(posts[14].malAnimeId, 315);
    assert.equal(result.submissionDurationMs, 1000);
    assert.equal(result.saved, 15);
    assert.equal(result.failed, 0);
});
