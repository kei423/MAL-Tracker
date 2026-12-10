import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresMalRequestLimiter, retryAfterSeconds, malRequestIntervalMs } from "../dist/mal-rate-limit.js";
import { MalError, MalRateLimitError } from "../dist/mal-error.js";

test("Retry-After supports seconds and HTTP dates without shortening long cooldowns", () => {
    assert.equal(retryAfterSeconds(new Response(null, { headers: { "Retry-After": "7200" } })), 7200);
    const now = Date.parse("2026-11-29T12:00:00Z");
    assert.equal(retryAfterSeconds(new Response(null, { headers: { "Retry-After": "Sun, 29 Nov 2026 12:02:00 GMT" } }), now), 120);
    assert.equal(retryAfterSeconds(new Response(null, { headers: { "Retry-After": "invalid" } })), 0);
    const saved = process.env.MAL_REQUEST_INTERVAL_MS;
    try {
        process.env.MAL_REQUEST_INTERVAL_MS = "0";
        assert.throws(malRequestIntervalMs, /between 100 and 60000/);
    } finally {
        if (saved === undefined) delete process.env.MAL_REQUEST_INTERVAL_MS;
        else process.env.MAL_REQUEST_INTERVAL_MS = saved;
    }
});

test("independent MAL callers share pacing and durable cooldowns without contacting MAL", { timeout: 30000 }, async t => {
    const schema = `rate_test_${randomUUID().replaceAll("-", "")}`;
    const config = { host: process.env.DB_HOST ?? "127.0.0.1", port: Number(process.env.DB_PORT ?? 5432),
        user: process.env.DB_USER ?? "tracker", password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME ?? "tracker", connectionTimeoutMillis: 5000 };
    const admin = new Pool(config);
    const a = new Pool({ ...config, max: 2, options: `-c search_path=${schema}` });
    const b = new Pool({ ...config, max: 2, options: `-c search_path=${schema}` });
    const limiterA = new PostgresMalRequestLimiter(a, () => 25, () => 2);
    const limiterB = new PostgresMalRequestLimiter(b, () => 25, () => 2);
    const reset = () => a.query("UPDATE mal_api_rate_limit SET next_allowed_at = 'epoch', cooldown_until = 'epoch', chunk_requests = 0");
    try {
        await admin.query(`CREATE SCHEMA ${schema}`);
        const migration = await readFile(new URL("../db/migrations/005-mal-rate-limit.sql", import.meta.url), "utf8");
        await a.query(migration); await a.query(migration);
        await t.test("a burst across separate pools is serialized with a minimum gap", async () => {
            const starts = [];
            let active = 0;
            await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 ? limiterA : limiterB).run(async () => {
                assert.equal(active++, 0);
                starts.push(performance.now());
                await new Promise(resolve => setTimeout(resolve, 5));
                active--;
                return Response.json({ ok: true });
            })));
            assert.equal(starts.length, 20);
            for (let index = 1; index < starts.length; index++) assert.ok(starts[index] - starts[index - 1] >= 24);
        });
        await t.test("pauses after each configured request chunk", async () => {
            await reset();
            const chunked = new PostgresMalRequestLimiter(a, () => 1, () => 2, 2, 30);
            const starts = [];
            await chunked.run(async () => { starts.push(performance.now()); return new Response(); });
            await chunked.run(async () => { starts.push(performance.now()); return new Response(); });
            await chunked.run(async () => { starts.push(performance.now()); return new Response(); });
            assert.ok(starts[2] - starts[1] >= 28);
        });
        await t.test("429 pauses other callers and newly started workers without sending", async () => {
            await reset();
            await limiterA.run(async () => new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
            const restarted = new PostgresMalRequestLimiter(b, () => 25, () => 2);
            let sends = 0;
            await assert.rejects(restarted.run(async () => { sends++; return new Response(); }),
                error => error instanceof MalRateLimitError && error.retryAfter >= 119);
            assert.equal(sends, 0);
            const { rows: [state] } = await b.query("SELECT cooldown_until > clock_timestamp() + interval '119 seconds' AS durable FROM mal_api_rate_limit");
            assert.equal(state.durable, true);
        });
        await t.test("403 and service-unavailable Retry-After pause subsequent sends", async () => {
            for (const status of [403, 503]) {
                await reset();
                await limiterB.run(async () => new Response(null, { status, headers: { "Retry-After": "3" } }));
                await assert.rejects(limiterA.run(async () => assert.fail("Cooldown must prevent an outbound call")), MalRateLimitError);
            }
        });
        await t.test("network failures preserve spacing and release the gate", async () => {
            await reset();
            const started = performance.now();
            await assert.rejects(limiterA.run(async () => { throw new MalError("Network unavailable"); }), /Network unavailable/);
            assert.equal((await limiterB.run(async () => new Response())).status, 200);
            assert.ok(performance.now() - started >= 24);
        });
        await t.test("a missing migration blocks requests rather than bypassing the limiter", async () => {
            await a.query("ALTER TABLE mal_api_rate_limit RENAME TO hidden_rate_limit");
            let sends = 0;
            await assert.rejects(limiterA.run(async () => { sends++; return new Response(); }), /migration 006/);
            assert.equal(sends, 0);
        });
    } finally {
        await a.end(); await b.end();
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await admin.end();
    }
});
