import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBaselineArgs, runBaseline } from "../scripts/baseline.mjs";
import { parseOutageArgs, runOutage } from "../scripts/outage.mjs";

const account = { userId: "7", malUserId: "1001", reauthRequired: false };
const rankingFor = url => {
    const params = new URL(url).searchParams;
    const count = Number(params.get('limit') ?? 100), offset = Number(params.get('offset') ?? 0);
    return { paging: { limit: count, offset }, data: Array.from({ length: count }, (_, index) => ({
        node: { id: offset + index + 1, title: 'Show ' + (offset + index + 1), num_episodes: 12 },
    })) };
};
const base = { log() {}, readAccount: async () => ({ userId: "7", malUserId: "1001" }) };

test("an older running API that ignores pagination is rejected before posting progress", async () => {
    for (const [parse, run] of [[parseBaselineArgs, runBaseline], [parseOutageArgs, runOutage]]) {
        await assert.rejects(run(parse([]), { ...base, async fetcher(url, init) {
            assert.notEqual(init.method, 'POST');
            if (url.endsWith('/accounts')) return Response.json({ accounts: [account] });
            return Response.json({ data: rankingFor('http://localhost/').data });
        } }), /running Tracker API does not support.*received 100 entries.*docker compose/);
    }
});

test("schedules 15 arrivals in each second independently of slow responses and preflight time", async () => {
    let clock = 0;
    const posts = [], pending = [], ids = new Set();
    const result = await runBaseline(parseBaselineArgs([]), { ...base,
        now: () => clock, sleep: async ms => { clock += ms; },
        async fetcher(url, init) {
            if (url.endsWith('/accounts')) { clock += 1000; return Response.json({ accounts: [account] }); }
            if (url.includes('/anime/ranking')) { clock += 2000; return Response.json(rankingFor(url)); }
            assert.ok(url.endsWith('/api/extension/progress'));
            const body = JSON.parse(init.body);
            assert.equal(body.userId, 7);
            assert.equal(body.malUserId, '1001');
            assert.equal(body.episode, 1);
            posts.push({ time: clock - 3000, body });
            ids.add(init.headers['X-Request-ID']);
            // All submissions must start even while earlier responses remain pending.
            await new Promise(resolve => {
                pending.push(resolve);
                if (pending.length === 150) pending.forEach(release => release());
            });
            return body.malAnimeId === 102 ? Response.json({}, { status: 503 })
                : Response.json({ saved: body.malAnimeId !== 103 });
        },
    });
    assert.equal(posts.length, 150);
    assert.equal(ids.size, 150);
    assert.equal(new Set(posts.map(post => post.body.malAnimeId)).size, 150);
    assert.equal(posts[0].body.malAnimeId, 101);
    assert.equal(posts[149].body.malAnimeId, 250);
    assert.ok(result.runId.startsWith('baseline-'));
    for (let second = 0; second < 10; second++) {
        assert.equal(posts.filter(post => Math.floor((post.time + 0.00001) / 1000) === second).length, 15);
    }
    assert.equal(posts[0].time, 0);
    assert.ok(Math.abs(posts[149].time - 149000 / 15) < 0.001);
    assert.equal(result.submissionDurationMs, 10000);
    assert.equal(result.saved, 148);
    assert.equal(result.skipped, 1);
    assert.equal(result.failed, 1);
});

test("dry run neither starts the timed window nor posts any progress", async () => {
    let reads = 0;
    const result = await runBaseline(parseBaselineArgs(['--dry-run']), { ...base,
        sleep: async () => assert.fail('Dry run must not schedule updates'),
        async fetcher(url, init) {
            reads++;
            assert.notEqual(init.method, 'POST');
            return Response.json(url.endsWith('/accounts') ? { accounts: [account] } : rankingFor(url));
        },
    });
    assert.equal(reads, 2);
    assert.equal(result.submitted, 0);
});

test("baseline accepts only the current account and fixed pacing", async () => {
    assert.equal(parseBaselineArgs([]).durationSeconds, 10);
    assert.equal(parseBaselineArgs(['--duration-seconds', '30']).durationSeconds, 30);
    for (const duration of ['0', '31', '1.5', 'invalid']) {
        assert.throws(() => parseBaselineArgs(['--duration-seconds', duration]), /between 1 and 30/);
    }
    assert.throws(() => parseBaselineArgs(['--delay-ms', '100']), /fixed at 15/);
    assert.throws(() => parseBaselineArgs(['--user-id', '8']), /Unknown option/);
    await assert.rejects(runBaseline(parseBaselineArgs([]), { ...base,
        async fetcher(url) {
            assert.ok(url.endsWith('/accounts'));
            return Response.json({ accounts: [{ ...account, malUserId: '2002' }] });
        },
    }), /last connected account is unavailable/);
});

test("outage workload uses steady arrivals and a separate ID prefix and dataset", async () => {
    let clock = 0;
    const posts = [];
    const options = parseOutageArgs([]);
    assert.equal(options.durationSeconds, 5);
    const result = await runOutage(options, { ...base, now: () => clock,
        sleep: async ms => { clock += ms; },
        async fetcher(url, init) {
            if (url.endsWith('/accounts')) return Response.json({ accounts: [account] });
            if (url.includes('/anime/ranking')) return Response.json(rankingFor(url));
            assert.match(init.headers['X-Request-ID'], /^outage-/);
            posts.push({ body: JSON.parse(init.body), time: clock });
            // Saved but not published describes the broker-down case.
            return Response.json({ saved: true, queued: false, syncState: 'pending' });
        },
    });
    assert.equal(posts.length, 75);
    assert.equal(posts[0].body.malAnimeId, 601);
    assert.equal(posts[74].body.malAnimeId, 675);
    assert.equal(result.submissionDurationMs, 5000);
    assert.ok(result.runId.startsWith('outage-'));
    for (let second = 0; second < 5; second++) {
        assert.equal(posts.filter(post => Math.floor((post.time + 0.00001) / 1000) === second).length, 15);
    }
    assert.equal(result.saved, 75);
});

test("real timer run honors a configurable one second window", { timeout: 10000 }, async () => {
    const starts = [];
    const result = await runBaseline(parseBaselineArgs(["--duration-seconds", "1"]), { ...base,
        async fetcher(url) {
            if (url.endsWith('/accounts')) return Response.json({ accounts: [account] });
            if (url.includes('/anime/ranking')) return Response.json(rankingFor(url));
            starts.push(performance.now());
            return Response.json({ saved: true });
        },
    });
    assert.equal(starts.length, 15);
    assert.ok(result.submissionDurationMs >= 1000);
    assert.ok(starts[14] - starts[0] >= 850, 'Requests must be paced rather than sent as a burst');
    assert.equal(result.failed, 0);
});
