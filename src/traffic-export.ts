import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestHandler } from "express";

interface LokiStream {
    stream: { service?: string; replica?: string; node?: string };
    values: [string, string][];
}

interface TrafficRecord {
    timestamp: string;
    service: string;
    replica: string;
    node: string;
    fields: Record<string, unknown>;
}

interface ExportOptions {
    from: number;
    to: number;
    replicas: Set<string> | null;
    includeHealth: boolean;
    requestId: string;
}

const columns = ["record_type", "range_start_utc", "range_end_utc", "time_utc", "scope",
    "replica", "metric", "value", "unit", "event", "request_id", "status", "duration_ms",
    "method", "path", "target", "operation", "table", "outcome", "row_count",
    "response_bytes", "job_id", "aborted", "purpose"] as const;
type Column = typeof columns[number];
const pageSize = 4000;
const selector = '{job=~"mal-tracker|mal-tracker-postgres"} | json | __error__=""';

function parseOptions(query: Record<string, unknown>): ExportOptions | null {
    const parseTime = (value: unknown) => typeof value === "string" && /^\d{10,13}$/.test(value)
        ? Number(value) : NaN;
    const from = parseTime(query.from);
    const to = parseTime(query.to);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to ||
        to > Date.now() + 86_400_000) return null;
    if (query.health !== undefined && query.health !== "false" && query.health !== ".*") return null;
    const requestId = query.request_id ?? "";
    if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{0,64}$/.test(requestId)) return null;
    const replica = query.replica ?? ".*";
    if (typeof replica !== "string" || replica.length > 1024) return null;
    let replicas: Set<string> | null = null;
    if (replica !== ".*" && replica !== "$__all") {
        const values = replica.split(",");
        if (!values.length || values.some((value) => !/^[a-zA-Z0-9_.-]{1,128}$/.test(value))) return null;
        replicas = new Set(values);
    }
    return { from, to, replicas, includeHealth: query.health === ".*", requestId };
}

function csvCell(value: unknown): string {
    const raw = value == null ? "" : String(value);
    // Keep spreadsheet applications from treating log fields as formulas.
    const safe = /^[\s]*[=+\-@]/.test(raw) ? "'" + raw : raw;
    return '"' + safe.replaceAll('"', '""') + '"';
}

function csvRow(values: Partial<Record<Column, unknown>>): string {
    return columns.map((column) => csvCell(values[column])).join(",") + "\r\n";
}

function percentile(values: number[], fraction: number): number | null {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const position = fraction * (sorted.length - 1);
    const low = Math.floor(position);
    const high = Math.ceil(position);
    return Math.round((sorted[low] + (sorted[high] - sorted[low]) * (position - low)) * 100) / 100;
}

async function* queryLogs(fetcher: typeof fetch, lokiUrl: string, start: bigint, end: bigint):
    AsyncGenerator<TrafficRecord> {
    const url = new URL("/loki/api/v1/query_range", lokiUrl);
    url.search = new URLSearchParams({ query: selector, start: String(start), end: String(end),
        direction: "forward", limit: String(pageSize) }).toString();
    const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error("Loki could not return traffic logs");
    const body = await response.json() as {
        status?: string;
        data?: { resultType?: string; result?: LokiStream[] };
    };
    if (body.status !== "success" || body.data?.resultType !== "streams" ||
        !Array.isArray(body.data.result)) throw new Error("Loki returned an invalid log response");
    const streams = body.data.result;
    const count = streams.reduce((total, stream) => total + stream.values.length, 0);
    if (count >= pageSize) {
        if (end - start <= 1n) throw new Error("Too many log entries share one timestamp");
        const middle = (start + end) / 2n;
        yield* queryLogs(fetcher, lokiUrl, start, middle);
        yield* queryLogs(fetcher, lokiUrl, middle, end);
        return;
    }
    const records: TrafficRecord[] = [];
    for (const stream of streams) {
        if (!Array.isArray(stream.values)) throw new Error("Loki returned an invalid log stream");
        for (const [timestamp, line] of stream.values) {
            let fields: Record<string, unknown>;
            try { fields = JSON.parse(line) as Record<string, unknown>; }
            catch { continue; }
            if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
            records.push({ timestamp, service: stream.stream.service ?? "",
                replica: stream.stream.replica ?? "", node: stream.stream.node ?? "", fields });
        }
    }
    records.sort((a, b) => BigInt(a.timestamp) < BigInt(b.timestamp) ? -1
        : BigInt(a.timestamp) > BigInt(b.timestamp) ? 1 : 0);
    yield* records;
}

interface Summary {
    requests: number;
    responses: number;
    serverEvents: number;
    errors: number;
    durations: number[];
    nameChecks: number;
    rabbitPublishes: number;
}

function summary(): Summary {
    return { requests: 0, responses: 0, serverEvents: 0, errors: 0, durations: [],
        nameChecks: 0, rabbitPublishes: 0 };
}

export async function writeTrafficCsv(writer: { writeFile(data: string): Promise<void> },
    options: ExportOptions, fetcher: typeof fetch = fetch,
    lokiUrl = process.env.LOKI_URL ?? "http://loki:3100") {
    const startUtc = new Date(options.from).toISOString();
    const endUtc = new Date(options.to).toISOString();
    await writer.writeFile(columns.map(csvCell).join(",") + "\r\n");
    const api = new Map<string, Summary>();
    const database = new Map(["pg1", "pg2", "pg3"].map((node) => [node, summary()]));
    let batch = "";
    for await (const record of queryLogs(fetcher, lokiUrl,
        BigInt(options.from) * 1_000_000n, BigInt(options.to) * 1_000_000n)) {
        const { fields, replica, service, node } = record;
        const event = String(fields.event ?? "");
        const isPostgres = /^pg[123]$/.test(node) &&
            (event === "db.table_request" || event === "db.statement" || event === "db.error");
        // Older server logs include infrastructure traffic and cannot be scoped safely.
        if (isPostgres && fields.workload !== "application") continue;
        if (event === "db.query" && fields.health_check === true) continue;
        if (!isPostgres && service !== "tracker" && service !== "load-balancer") continue;
        if (!isPostgres && service === "tracker" && options.replicas && !options.replicas.has(replica)) continue;
        if (!isPostgres && service === "tracker" && !options.includeHealth && fields.health_check === true) continue;
        if (!isPostgres && service === "load-balancer" && fields.path === "/api/db/health") continue;
        if (!isPostgres && options.requestId && !String(fields.request_id ?? "").includes(options.requestId)) continue;
        const instance = isPostgres ? node : replica;
        const scope = isPostgres ? "database" : event === "db.query" ? "api_database_call"
            : event === "amqp.publish" ? "rabbitmq"
                : event === "http.client" ? "mal" : service === "load-balancer" ? "load-balancer" : "api";
        const duration = Number(fields.duration_ms);
        const status = Number(fields.status);
        if (isPostgres) {
            const totals = database.get(node)!;
            if (event === "db.table_request") totals.requests++;
            else totals.serverEvents++;
            if (event === "db.error") totals.errors++;
            if (event === "db.statement" && Number.isFinite(duration) && duration >= 0) {
                totals.durations.push(duration);
            }
            // Timing records feed summaries, but are not separate application
            // requests and add no useful detail to the exported call log.
            if (event === "db.statement") continue;
        } else if (service === "tracker") {
            const totals = api.get(replica) ?? summary();
            api.set(replica, totals);
            if (event === "http.request") totals.requests++;
            if (event === "http.response") {
                totals.responses++;
                if (status >= 400) totals.errors++;
            }
            if (event === "http.response" && Number.isFinite(duration) && duration >= 0) {
                totals.durations.push(duration);
            }
            if (event === "http.client" && fields.activity === "name_check") totals.nameChecks++;
            if (event === "amqp.publish") totals.rabbitPublishes++;
        }
        batch += csvRow({ record_type: "event", range_start_utc: startUtc, range_end_utc: endUtc,
            time_utc: new Date(Number(BigInt(record.timestamp) / 1_000_000n)).toISOString(),
            scope, replica: instance, event, request_id: fields.request_id, status: fields.status,
            duration_ms: fields.duration_ms, method: fields.method, path: fields.path,
            target: fields.target, operation: fields.operation, table: fields.table,
            outcome: fields.outcome, row_count: fields.row_count, purpose: fields.purpose,
            response_bytes: fields.response_bytes, job_id: fields.job_id, aborted: fields.aborted });
        if (batch.length >= 64_000) {
            await writer.writeFile(batch);
            batch = "";
        }
    }
    if (batch) await writer.writeFile(batch);
    const metric = (scope: string, replica: string, name: string, value: number | null, unit: string) =>
        csvRow({ record_type: "metric", range_start_utc: startUtc, range_end_utc: endUtc,
            scope, replica, metric: name, value: value ?? "", unit });
    for (const [scope, groups] of [["api", api], ["database", database]] as const) {
        for (const [replica, totals] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
            const denominator = scope === "api" ? totals.responses : totals.serverEvents;
            await writer.writeFile(
                metric(scope, replica, "request_count", totals.requests, "calls") +
                metric(scope, replica, "error_rate", denominator ? Math.round(totals.errors / denominator * 10_000) / 100 : null, "percent") +
                metric(scope, replica, "p50_latency", percentile(totals.durations, 0.50), "ms") +
                metric(scope, replica, "p99_latency", percentile(totals.durations, 0.99), "ms") +
                (scope === "api" ? metric(scope, replica, "name_checks", totals.nameChecks, "calls") +
                    metric(scope, replica, "rabbitmq_publishes", totals.rabbitPublishes, "calls") : ""));
        }
    }
}

export function createTrafficExportHandler(fetcher: typeof fetch = fetch,
    lokiUrl = process.env.LOKI_URL ?? "http://loki:3100"): RequestHandler {
    return async (req, res) => {
        const options = parseOptions(req.query);
        if (!options) {
            res.status(400).json({ error: "Provide valid from/to epoch milliseconds and dashboard filters" });
            return;
        }
        let directory: string | undefined;
        try {
            directory = await mkdtemp(join(tmpdir(), "tracker-traffic-"));
            const filename = "mal-tracker-traffic-" + options.from + "-" + options.to + ".csv";
            const file = join(directory, filename);
            const handle = await open(file, "w");
            try { await writeTrafficCsv(handle, options, fetcher, lokiUrl); }
            finally { await handle.close(); }
            res.download(file, filename, async (error) => {
                await rm(directory!, { recursive: true, force: true }).catch(() => {});
                if (error && !res.headersSent) res.status(502).json({ error: "Could not download traffic export" });
            });
        } catch {
            if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
            if (!res.headersSent) res.status(502).json({ error: "Could not export traffic logs" });
        }
    };
}
