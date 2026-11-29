import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const grafana = "http://127.0.0.1:3001";
const logsApi = `${grafana}/api/datasources/proxy/uid/tracker-loki/loki/api/v1`;

async function json(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const body = await response.text();
    assert.equal(response.status, 200, `${url}: ${body.slice(0, 500)}`);
    return JSON.parse(body);
}

test("Grafana receives correlated, redacted traffic from all three replicas and the proxy", async () => {
    assert.equal((await json(`${grafana}/api/health`)).database, "ok");
    const { dashboard } = await json(`${grafana}/api/dashboards/uid/tracker-traffic`);
    assert.equal(dashboard.title, "API traffic");
    const titles = new Set(dashboard.panels.map(panel => panel.title));
    assert.ok(!dashboard.templating.list.some(variable => variable.name === "replica"));
    for (const index of [1, 2, 3]) {
        for (const metric of ["requests", "error rate", "p50 latency", "p99 latency"]) {
            assert.ok(titles.has("Tracker " + index + " · " + metric));
            assert.ok(titles.has("PostgreSQL pg" + index + " · " + (metric === "requests" ? "table requests" : metric)));
        }
    }
    assert.ok(titles.has("Export selected time range"));
    assert.ok(titles.has("PostgreSQL node events"));
    const exportPanel = dashboard.panels.find(panel => panel.id === 28);
    assert.ok(exportPanel.options.content.includes("Download CSV log table"));
    assert.ok(exportPanel.options.content.includes("/api/traffic/export.csv"));
    assert.equal(dashboard.links[0].title, "Download CSV log table");
    assert.equal(dashboard.links[0].url, exportPanel.options.content.split('href="')[1].split('"')[0]);
    const latency = dashboard.panels.find(panel => panel.id === 6);
    assert.equal(latency?.title, "Response latency · p50 / p95 / p99");
    assert.deepEqual(latency.targets.map(target => target.legendFormat),
        ["{{replica}} p50", "{{replica}} p95", "{{replica}} p99"]);
    for (const percentile of ["0.50", "0.95", "0.99"]) {
        assert.ok(latency.targets.some(target => target.expr.includes("quantile_over_time(" + percentile + ",")));
    }
    for (const title of ["Name checks", "RabbitMQ publish attempts", "Database queries",
        "Name checks by replica", "RabbitMQ publishes by replica", "API database calls by tracker replica",
        "Name check log", "RabbitMQ publish log", "Database query log"]) {
        assert.ok(titles.has(title), "Missing dashboard panel: " + title);
    }
    const prefix = `traffic-smoke-${randomUUID()}`;
    const canary = `private-${randomUUID()}`;
    const start = (BigInt(Date.now() - 5000) * 1000000n).toString();
    const requests = new Map();
    for (let index = 0; index < 15; index++) {
        const requestId = `${prefix}-${index}`;
        const response = await fetch(`http://127.0.0.1:3000/api/users?token=${canary}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Request-ID": requestId, Authorization: `Bearer ${canary}` },
            body: JSON.stringify({ malUserId: -1, token: canary }),
        });
        assert.equal(response.status, 400);
        assert.equal(response.headers.get("x-request-id"), requestId);
        requests.set(requestId, response.headers.get("x-tracker-instance"));
        await response.text();
    }
    const dbRequests = new Map();
    for (let index = 0; index < 6; index++) {
        const requestId = prefix + "-db-" + index;
        const response = await fetch("http://127.0.0.1:3000/api/sync/jobs?userId=1", {
            headers: { "X-Request-ID": requestId },
        });
        assert.equal(response.status, 200);
        dbRequests.set(requestId, response.headers.get("x-tracker-instance"));
        await response.text();
    }
    const tableResponse = await fetch("http://127.0.0.1:3000/api/sync/jobs?userId=1", {
        headers: { "X-Request-ID": prefix + "-table" },
    });
    assert.equal(tableResponse.status, 200);
    await tableResponse.text();
    const probeId = prefix + "-health-probe";
    const probe = await fetch("http://127.0.0.1:3000/api/db/health", {
        headers: { "X-Request-ID": probeId },
    });
    assert.equal(probe.status, 200);
    await probe.text();
    assert.equal(new Set(requests.values()).size, 3, "Traffic must reach three API instances");
    const query = `{job="mal-tracker"} |= "${prefix}"`;
    let records = [];
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
        const params = new URLSearchParams({ query, start, limit: "1000" });
        const result = await json(`${logsApi}/query_range?${params}`);
        records = result.data.result.flatMap(stream => stream.values.map(([, line]) => ({ labels: stream.stream, ...JSON.parse(line) })));
        if (records.length >= requests.size * 3 + dbRequests.size * 4) break;
        await delay(1000);
    }
    assert.ok(records.length >= requests.size * 3 + dbRequests.size * 4,
        "Expected incoming, response, database, and proxy events in Loki");
    assert.doesNotMatch(JSON.stringify(records), new RegExp(canary), "Logs must not contain query, authorization, or body secrets");
    const replicas = new Set();
    for (const [requestId, instance] of requests) {
        const events = records.filter(record => record.request_id === requestId);
        const inbound = events.find(record => record.event === "http.request");
        const outbound = events.find(record => record.event === "http.response");
        const proxy = events.find(record => record.event === "proxy.response");
        assert.equal(inbound?.instance, instance);
        assert.equal(outbound?.instance, instance);
        assert.equal(outbound?.status, 400);
        assert.equal(inbound?.level, "info");
        assert.equal(outbound?.level, "warn");
        assert.ok(outbound.duration_ms >= 0);
        assert.equal(proxy?.status, 400);
        assert.equal(inbound.path, "/api/users");
        assert.equal(proxy.path, "/api/users");
        replicas.add(inbound.labels.replica);
    }
    assert.equal(replicas.size, 3, "Collector must label three distinct replicas");
    for (const [requestId, instance] of dbRequests) {
        const query = records.find(record => record.request_id === requestId && record.event === "db.query");
        assert.equal(query?.instance, instance);
        assert.equal(query?.operation, "SELECT");
        assert.equal(query?.target, "postgresql");
        assert.ok(query?.row_count >= 0);
        assert.equal(query?.health_check, false);
        assert.ok(query?.duration_ms >= 0);
        assert.ok(replicas.has(query?.labels.replica));
    }
    assert.ok(!records.some(record => record.request_id === probeId && record.event === "db.query"));
    const nodeQuery = '{job="mal-tracker-postgres"} | json | workload="application" | event=~"db.statement|db.error"';
    const nodeResult = await json(logsApi + "/query_range?" + new URLSearchParams({
        query: nodeQuery, start: String(BigInt(Date.now() - 300_000) * 1_000_000n), limit: "1000",
    }));
    const nodeRecords = nodeResult.data.result.flatMap(stream =>
        stream.values.map(([, line]) => ({ node: stream.stream.node, line })));
    assert.ok(nodeRecords.length > 0);
    // Workload goes to the current primary; idle standbys need not emit events.
    assert.ok(nodeRecords.every(record => /^pg[123]$/.test(record.node)));
    assert.ok(nodeRecords.every(record => !/SELECT|UPDATE|INSERT|relation|token/.test(record.line)));
    const tableQuery = '{job="mal-tracker-postgres"} | json | workload="application" | event="db.table_request"';
    let tableRecords = [];
    for (let index = 0; index < 10; index++) {
        const tableResult = await json(logsApi + "/query_range?" + new URLSearchParams({
            query: tableQuery, start, limit: "1000",
        }));
        tableRecords = tableResult.data.result.flatMap(stream =>
            stream.values.map(([, line]) => ({ node: stream.stream.node, ...JSON.parse(line) })));
        if (tableRecords.some(record => record.table === "sync_jobs")) break;
        await delay(1000);
    }
    assert.ok(tableRecords.some(record => record.table === "sync_jobs" && /^pg[123]$/.test(record.node)));
    assert.ok(tableRecords.every(record => /^[a-z_]+$/.test(record.table) &&
        ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "MERGE", "CREATE", "ALTER"].includes(record.operation)));

    // Execute every provisioned panel expression so syntax errors cannot hide in an empty panel.
    for (const panel of dashboard.panels) {
        for (const target of panel.targets ?? []) {
            const expr = target.expr.replaceAll("$__range", "15m").replaceAll("$__interval", "1m")
                .replaceAll("$replica", ".*").replaceAll("$health", "false").replaceAll("${request_id:regex}", prefix);
            const result = await json(`${logsApi}/query_range?${new URLSearchParams({ query: expr, start, step: "60", limit: "1000" })}`);
            assert.equal(result.status, "success", `Panel query failed: ${panel.title}`);
        }
    }
    const exportParams = new URLSearchParams({
        from: String(Date.now() - 60_000), to: String(Date.now()),
        replica: ".*", health: ".*", request_id: prefix,
    });
    const exportResponse = await fetch("http://127.0.0.1:3000/api/traffic/export.csv?" + exportParams);
    assert.equal(exportResponse.status, 200);
    assert.match(exportResponse.headers.get("content-disposition"), /attachment;.*\.csv/);
    const csv = await exportResponse.text();
    assert.ok(csv.startsWith('"record_type"'));
    assert.ok(csv.includes('"db.query"'));
    assert.ok(!csv.includes('"db.statement"'));
    assert.ok(csv.includes('"db.table_request"'));
    for (const node of ["pg1", "pg2", "pg3"]) {
        assert.ok(csv.includes('"database","' + node + '","request_count"'));
    }
    assert.ok(csv.includes('"request_count"'));
});
