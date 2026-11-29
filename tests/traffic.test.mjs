import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../dist/app.js";
import { logDatabaseTraffic } from "../dist/db-traffic.js";
import { writeTrafficCsv } from "../dist/traffic-export.js";
import { logOutboundHttp } from "../dist/traffic.js";
import { databasePurpose } from "../dist/db-purpose.js";
import ts from "typescript";

test("real worker queries have distinct purposes without exposing SQL or values", async () => {
    const sql = [];
    for (const name of ["list-sync-loop", "outbox", "mal-list", "mal"]) {
        const file = await readFile(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
        const tree = ts.createSourceFile(name + '.ts', file, ts.ScriptTarget.Latest, true);
        const visit = node => {
            if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
                node.expression.name.text === 'query' && node.arguments[0] &&
                (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))) {
                sql.push(node.arguments[0].text);
            }
            ts.forEachChild(node, visit);
        };
        visit(tree);
    }
    const expected = [
        ['SELECT user_id FROM mal_accounts', 'Find accounts due for MAL list sync'],
        ['FOR UPDATE SKIP LOCKED', 'Find and lock a pending job to publish'],
        ['SELECT * FROM mal_accounts', 'Read and lock MAL account credentials'],
        ['SELECT list_sync_generation', 'Read account sync generation'],
        ['SELECT 1 FROM sync_jobs WHERE user_id', 'Check pending jobs before merging MAL list'],
        ['Superseded by MAL list import', 'Supersede outdated jobs before MAL list merge'],
        ['DELETE FROM mal_list_entries', 'Remove entries missing from MAL list'],
        ['DELETE FROM progress', 'Remove progress missing from MAL list'],
        ['UPDATE mal_accounts SET list_synced_at', 'Record successful list sync and schedule next run'],
        ['SELECT clock_timestamp()', 'Read database time for list snapshot'],
        ['pg_try_advisory_lock(', 'Prevent concurrent MAL list imports'],
        ['BEGIN', 'Start database transaction'],
    ];
    for (const [fragment, purpose] of expected) {
        const statement = sql.find(statement => statement.includes(fragment));
        assert.ok(statement, 'Missing real query: ' + fragment);
        assert.equal(databasePurpose(statement, '', null), purpose);
    }
    assert.equal(databasePurpose('SELECT secret FROM private_table WHERE password = private_value', 'SELECT', 'private_table'),
        'Execute application database call');
});

test("database collector accepts application sessions and rejects probes and infrastructure", async () => {
    const config = await readFile(new URL("../observability/config.alloy", import.meta.url), "utf8");
    const selectors = config.split(/\r?\n/).filter(line => line.includes('selector =') && line.includes('PGLOG'));
    assert.equal(selectors.length, 3);
    const patterns = selectors.map(line => {
        const selector = JSON.parse(line.slice(line.indexOf('=') + 1).trim());
        return new RegExp(selector.split(' !~ ')[1].slice(1, -1));
    });
    const events = [
        'LOG:  MAL_TABLE_REQUEST operation=SELECT table=users',
        'LOG:  duration: 1.25 ms',
        'ERROR:  private-error',
    ];
    for (const [index, pattern] of patterns.entries()) {
        assert.ok(pattern.test(`PGLOG pid=123 app=mal-tracker-app sqlstate=00000${events[index]}`));
        for (const app of ['mal-tracker-health', 'patroni', 'psql', 'walreceiver', '']) {
            assert.ok(!pattern.test(`PGLOG pid=123 app=${app} sqlstate=00000${events[index]}`));
        }
        assert.ok(!pattern.test(`PGLOG pid=123 sqlstate=00000${events[index]}`), 'Old unscoped events must be excluded');
    }
    assert.ok(patterns[0].test('PGLOG pid=123 app=mal-tracker-app sqlstate=00000LOG:  MAL_TABLE_REQUEST operation=SELECT table=users purpose=Read user records'));
    assert.ok(!patterns[0].test('PGLOG pid=123 app=mal-tracker-app sqlstate=00000LOG:  MAL_TABLE_REQUEST operation=SELECT table=users purpose="private-value"'));
    const dashboard = JSON.parse(await readFile(new URL('../observability/grafana/dashboards/traffic.json', import.meta.url), 'utf8'));
    for (const panel of dashboard.panels) {
        for (const target of panel.targets ?? []) {
            if (target.expr.includes('mal-tracker-postgres')) assert.ok(target.expr.includes('workload="application"'));
            if (target.expr.includes('event="db.query"')) assert.ok(target.expr.includes('health_check="false"'));
        }
    }
});

test("health endpoint uses its dedicated pool rather than the application pool", async () => {
    let probes = 0;
    const app = createApp({ query() { throw new Error('Workload pool used for health check'); } }, undefined, undefined,
        { healthPool: { async query() { probes++; return { rows: [] }; } } });
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/db/health`);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { database: 'ok' });
        assert.equal(probes, 1);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test("traffic logs correlate concurrent requests and outbound calls without retaining secrets", async () => {
    const lines = [];
    const originalLog = console.log;
    console.log = line => lines.push(JSON.parse(line));
    const pool = { query: async () => ({ rows: [] }) };
    const app = createApp(pool);
    app.get("/test/outbound", async (req, res) => {
        const milliseconds = req.get("X-Request-ID") === "request-a" ? 25 : 5;
        const fakeFetch = async () => { await delay(milliseconds); return new Response("ok", { status: 200 }); };
        await logOutboundHttp(fakeFetch, "https://api.myanimelist.net/v2/anime?token=secret-query", {
            method: "POST", headers: { Authorization: "Bearer secret-header" }, body: "secret-body",
        });
        res.json({ ok: true });
    });
    let onWaiting;
    const waiting = new Promise(resolve => { onWaiting = resolve; });
    app.get("/test/wait", (_req, _res) => onWaiting());
    const server = app.listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const base = `http://127.0.0.1:${server.address().port}`;
        await Promise.all(["request-a", "request-b"].map(async requestId => {
            const response = await fetch(`${base}/test/outbound?code=secret-inbound`, {
                headers: { "X-Request-ID": requestId, Authorization: "Bearer inbound-secret" },
            });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get("x-request-id"), requestId);
            assert.ok(response.headers.get("x-tracker-instance"));
            await response.text();
        }));
        for (const requestId of ["request-a", "request-b"]) {
            const events = lines.filter(line => line.request_id === requestId);
            assert.deepEqual(events.map(line => line.event), ["http.request", "http.client", "http.response"]);
            assert.ok(events.every(line => line.instance && line.timestamp));
            assert.equal(events[1].target, "api.myanimelist.net");
            assert.equal(events[1].status, 200);
            assert.equal(events[2].status, 200);
            assert.equal(events[2].response_bytes, Buffer.byteLength('{"ok":true}'));
            assert.ok(events[2].duration_ms >= 0);
        }

        const malformed = await fetch(`${base}/api/users?code=malformed-secret-query`, {
            method: "POST", headers: { "Content-Type": "application/json", "X-Request-ID": "malformed" },
            body: '{"token":"malformed-secret-body", invalid}',
        });
        assert.equal(malformed.status, 400);
        assert.deepEqual(await malformed.json(), { error: "Invalid request" });
        assert.equal(lines.find(line => line.request_id === "malformed" && line.event === "http.response").status, 400);

        const nested = await fetch(`${base}/api/extension/anime/search?userId=invalid&q=secret-nested-query`, {
            headers: { "X-Request-ID": "nested-router" },
        });
        assert.equal(nested.status, 400);
        await nested.text();
        const nestedEvents = lines.filter(line => line.request_id === "nested-router");
        assert.equal(nestedEvents.length, 2);
        assert.ok(nestedEvents.every(line => line.path === "/api/extension/anime/search"), "Mounted routes must retain their full original path");
        assert.equal(nestedEvents[1].level, "warn");

        const health = await fetch(`${base}/api/db/health`, { headers: { "X-Request-ID": "not a valid ID" } });
        await health.text();
        const generatedId = health.headers.get("x-request-id");
        assert.match(generatedId, /^[\da-f-]{36}$/);
        assert.ok(lines.filter(line => line.request_id === generatedId).every(line => line.health_check));

        await assert.rejects(logOutboundHttp(async () => { throw new Error("secret-network-error"); },
            "https://myanimelist.net/v1/oauth2/token?code=secret-token", { method: "POST", body: "secret-refresh-token" }));
        assert.equal(lines.at(-1).outcome, "network_error");
        assert.equal(lines.at(-1).status, 0);
        assert.equal(lines.at(-1).level, "error");

        await logOutboundHttp(async () => new Response("ok"), "https://api.myanimelist.net/v2/anime?q=secret-search", {});
        assert.equal(lines.at(-1).activity, "name_check");
        await logOutboundHttp(async () => new Response("ok"),
            "https://api.myanimelist.net/v2/anime/123/my_list_status", { method: "PUT" });
        assert.equal(lines.at(-1).activity, "mal_api");

        const abort = new AbortController();
        const pending = fetch(`${base}/test/wait`, { signal: abort.signal, headers: { "X-Request-ID": "aborted" } });
        const rejection = assert.rejects(pending);
        await waiting;
        abort.abort();
        await rejection;
        for (let attempt = 0; attempt < 20 && !lines.some(line => line.request_id === "aborted" && line.event === "http.response"); attempt++) await delay(10);
        const aborted = lines.filter(line => line.request_id === "aborted" && line.event === "http.response");
        assert.equal(aborted.length, 1);
        assert.equal(aborted[0].status, 499);
        assert.equal(aborted[0].aborted, true);
        assert.doesNotMatch(JSON.stringify(lines), /secret|Bearer|Authorization|not a valid ID/);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        console.log = originalLog;
    }
});

test("database logs retain replica correlation and timings without SQL text or values", async () => {
    const lines = [];
    const markers = [];
    const originalLog = console.log;
    console.log = line => lines.push(JSON.parse(line));
    const client = {
        query(sql, values, callback) {
            if (sql === "SELECT public.tracker_log_table_request($1, $2, $3)") markers.push(values);
            if (sql.startsWith("DELETE")) return Promise.reject(new Error("private-db-error"));
            const result = { rows: [{ value: 1 }], rowCount: 1 };
            const done = typeof values === "function" ? values : callback;
            if (done) { queueMicrotask(() => done(null, result)); return; }
            return Promise.resolve(result);
        },
    };
    const pool = new EventEmitter();
    pool.query = (...args) => client.query(...args);
    logDatabaseTraffic(pool);
    pool.emit("connect", client);
    const app = createApp(pool);
    app.get("/test/database", async (_req, res) => {
        await client.query("SELECT value FROM users WHERE secret = $1", ["private-value"]);
        await new Promise((resolve, reject) => client.query(
            "UPDATE sync_jobs SET secret = $1", ["private-value"],
            error => error ? reject(error) : resolve()));
        await assert.rejects(client.query("DELETE FROM users WHERE secret = $1", ["private-value"]));
        await client.query("SELECT 1");
        res.json({ ok: true });
    });
    const server = app.listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const base = "http://127.0.0.1:" + server.address().port;
        const response = await fetch(base + "/test/database", { headers: { "X-Request-ID": "db-test" } });
        assert.equal(response.status, 200);
        await response.text();
        const queries = lines.filter(line => line.event === "db.query");
        assert.deepEqual(queries.map(line => [line.operation, line.table, line.row_count]),
            [["SELECT", "users", 1], ["UPDATE", "sync_jobs", 1], ["DELETE", "users", null],
                ["SELECT", null, 1]]);
        assert.ok(queries.every(line => line.request_id === "db-test" && line.instance &&
            line.duration_ms >= 0));
        assert.deepEqual(queries.map(line => line.outcome), ["ok", "ok", "error", "ok"]);
        assert.deepEqual(queries.map(line => line.purpose), ["Read user records", "Update sync job records",
            "Delete user records", "Execute application database call"]);
        assert.deepEqual(markers, [["SELECT", "users", "Read user records"],
            ["UPDATE", "sync_jobs", "Update sync job records"], ["DELETE", "users", "Delete user records"]]);
        // A probe still runs, but produces neither a database event nor a marker.
        const beforeHealth = lines.filter(line => line.event === "db.query").length;
        const health = await fetch(base + "/api/db/health");
        assert.equal(health.status, 200);
        await health.text();
        assert.equal(lines.filter(line => line.event === "db.query").length, beforeHealth);
        assert.equal(markers.length, 3);
        // Worker queries have no HTTP context and must still be tracked.
        await client.query("SELECT * FROM sync_jobs");
        assert.equal(lines.at(-1).event, "db.query");
        assert.equal(lines.at(-1).request_id, null);
        assert.doesNotMatch(JSON.stringify(lines), /private-value|private-db-error|WHERE secret|SET secret/);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        console.log = originalLog;
    }
});

test("traffic export writes filtered events and per-replica API/database metrics", async () => {
    const now = Date.now();
    const from = now - 60_000;
    const to = now;
    let tick = BigInt(from) * 1_000_000n;
    const event = (fields) => [String(++tick), JSON.stringify(fields)];
    const databaseEvent = (fields) => event({ workload: "application", ...fields });
    const streams = [
        { stream: { service: "tracker", replica: "tracker-1" }, values: [
            event({ event: "http.request", request_id: "chosen", path: "/api/users", health_check: false }),
            event({ event: "http.response", request_id: "chosen", status: 500, duration_ms: 10, health_check: false }),
            event({ event: "http.request", request_id: "chosen", path: "/api/users", health_check: false }),
            event({ event: "http.response", request_id: "chosen", status: 200, duration_ms: 30, health_check: false }),
            event({ event: "db.query", request_id: "chosen", operation: "SELECT", table: "users", purpose: "Read user records",
                duration_ms: 2, outcome: "ok", health_check: false }),
            event({ event: "db.query", request_id: "chosen", operation: "UPDATE", table: "users",
                duration_ms: 4, outcome: "error", health_check: false }),
            event({ event: "http.client", request_id: "chosen", activity: "name_check", duration_ms: 3, health_check: false }),
            event({ event: "amqp.publish", request_id: "chosen", outcome: "confirmed", duration_ms: 5, health_check: false }),
            event({ event: "db.query", request_id: "probe", duration_ms: 1, health_check: true }),
        ] },
        { stream: { service: "tracker", replica: "tracker-2" }, values: [
            event({ event: "http.request", request_id: "other", health_check: false }),
        ] },
        { stream: { node: "pg1" }, values: [
            databaseEvent({ event: "db.table_request", operation: "SELECT", table: "users", purpose: "Read user records" }),
            ...Array.from({ length: 8 }, () => databaseEvent({ event: "db.statement", duration_ms: 1 })),
            event({ event: "db.statement", duration_ms: 99999 }),
            event({ event: "db.error" }),
        ] },
        { stream: { node: "pg2" }, values: [
            databaseEvent({ event: "db.table_request", operation: "SELECT", table: "progress" }),
            databaseEvent({ event: "db.table_request", operation: "UPDATE", table: "progress" }),
            databaseEvent({ event: "db.statement", duration_ms: 2 }),
            databaseEvent({ event: "db.statement", duration_ms: 4 }),
            databaseEvent({ event: "db.error" }),
        ] },
        { stream: { node: "pg3" }, values: [
            databaseEvent({ event: "db.table_request", operation: "INSERT", table: "anime" }),
            databaseEvent({ event: "db.statement", duration_ms: 3 }),
        ] },
    ];
    const fetcher = async url => {
        assert.equal(url.searchParams.get("start"), String(BigInt(from) * 1_000_000n));
        assert.equal(url.searchParams.get("end"), String(BigInt(to) * 1_000_000n));
        return new Response(JSON.stringify({ status: "success", data: { resultType: "streams", result: streams } }));
    };
    const chunks = [];
    await writeTrafficCsv({ async writeFile(data) { chunks.push(data); } },
        { from, to, replicas: new Set(["tracker-1"]), includeHealth: true, requestId: "" },
        fetcher, "http://loki:3100");
    const csv = chunks.join("");
    assert.ok(csv.split('\r\n')[0].endsWith(',"purpose"'));
    assert.equal((csv.match(/Read user records/g) ?? []).length, 2);
    const metrics = csv.split("\r\n").filter(line => line.startsWith('"metric"'));
    assert.equal(csv.split("\r\n").filter(line => line.startsWith('"event"')).length, 13);
    assert.ok(!csv.includes('"db.statement"'), 'Timing records must not clutter the event table');
    assert.ok(metrics.some(line => line.includes('"api","tracker-1","request_count","2","calls"')));
    assert.ok(metrics.some(line => line.includes('"api","tracker-1","error_rate","50","percent"')));
    assert.ok(metrics.some(line => line.includes('"api","tracker-1","p50_latency","20","ms"')));
    assert.ok(metrics.some(line => line.includes('"api","tracker-1","p99_latency","29.8","ms"')));
    assert.ok(metrics.some(line => line.includes('"database","pg1","request_count","1","calls"')));
    assert.ok(metrics.some(line => line.includes('"database","pg1","p50_latency","1","ms"')),
        'Hidden timing records must still contribute to latency summaries');
    assert.ok(metrics.some(line => line.includes('"database","pg2","request_count","2","calls"')));
    assert.ok(metrics.some(line => line.includes('"database","pg2","error_rate","33.33","percent"')));
    assert.ok(metrics.some(line => line.includes('"database","pg2","p50_latency","3","ms"')));
    assert.ok(metrics.some(line => line.includes('"database","pg2","p99_latency","3.98","ms"')));
    assert.ok(metrics.some(line => line.includes('"database","pg3","request_count","1","calls"')));
    assert.ok(metrics.some(line => line.includes('"api","tracker-1","name_checks","1","calls"')));
    assert.ok(metrics.some(line => line.includes('"api","tracker-1","rabbitmq_publishes","1","calls"')));
    assert.doesNotMatch(csv, /tracker-2|probe|private|99999/);
});

test("traffic export includes every log entry when Loki reaches its page limit", async () => {
    const to = Date.now();
    const from = to - 10_000;
    const start = BigInt(from) * 1_000_000n;
    const values = Array.from({ length: 4001 }, (_, index) => [
        String(start + BigInt(index + 1) * 1_000_000n),
        JSON.stringify({ event: "http.request", request_id: "page-test", health_check: false }),
    ]);
    let calls = 0;
    const fetcher = async url => {
        calls++;
        const low = BigInt(url.searchParams.get("start"));
        const high = BigInt(url.searchParams.get("end"));
        const page = values.filter(([timestamp]) => BigInt(timestamp) >= low && BigInt(timestamp) < high).slice(0, 4000);
        return new Response(JSON.stringify({ status: "success", data: { resultType: "streams",
            result: [{ stream: { service: "tracker", replica: "tracker-1" }, values: page }] } }));
    };
    const chunks = [];
    await writeTrafficCsv({ async writeFile(data) { chunks.push(data); } },
        { from, to, replicas: null, includeHealth: false, requestId: "" }, fetcher, "http://loki:3100");
    assert.ok(calls > 1);
    assert.equal((chunks.join("").match(/^"event"/gm) ?? []).length, 4001);
});
