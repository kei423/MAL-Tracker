import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";
import { logTraffic, trafficContext } from "./traffic.js";
import { databasePurpose } from "./db-purpose.js";

const tables = new Set(["users", "anime", "progress", "sync_jobs", "mal_accounts",
    "transactions", "mal_list_entries"]);
const operations = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "MERGE",
    "CREATE", "ALTER", "BEGIN", "COMMIT", "ROLLBACK"]);
const tableReference = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE|TRUNCATE)\s+(?:"?[a-z_][a-z_0-9]*"?\.)?"?([a-z_][a-z_0-9]*)"?/ig;
const tableRequestMarker = "SELECT public.tracker_log_table_request($1, $2, $3)";

function trackedTable(statement: string): string | null {
    for (const match of statement.matchAll(tableReference)) {
        const table = match[1].toLowerCase();
        if (tables.has(table)) return table;
    }
    return null;
}

// Install before the API starts accepting requests. pg-pool emits "connect"
// before handing a newly created client to pool.query() or pool.connect().
export function logDatabaseTraffic(pool: Pool) {
    pool.on("connect", (client: PoolClient) => {
        const originalQuery = client.query;
        client.query = ((...args: unknown[]) => {
            const statement = typeof args[0] === "string" ? args[0]
                : typeof args[0] === "object" && args[0] !== null && "text" in args[0]
                    ? String(args[0].text) : "";
            const verb = /^\s*([a-z]+)/i.exec(statement)?.[1].toUpperCase() ?? "";
            const cteVerb = verb === "WITH" ? /\b(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(statement)?.[1].toUpperCase() : undefined;
            const operation = operations.has(verb) ? verb : cteVerb ?? "OTHER";
            const table = trackedTable(statement);
            const purpose = databasePurpose(statement, operation, table);
            const request = trafficContext();
            if (request?.health_check) return Reflect.apply(originalQuery, client, args);
            let start = performance.now();
            let logged = false;
            const finish = (error: unknown, rowCount?: number | null) => {
                if (logged) return;
                logged = true;
                logTraffic({ event: "db.query", direction: "outbound", target: "postgresql",
                    operation, table, purpose, outcome: error ? "error" : "ok",
                    duration_ms: Math.round((performance.now() - start) * 100) / 100,
                    row_count: rowCount ?? null, request_id: request?.request_id ?? null,
                    health_check: request?.health_check ?? false });
            };
            const callbackIndex = args.findIndex((arg) => typeof arg === "function");
            if (callbackIndex !== -1) {
                const callback = args[callbackIndex] as (...values: unknown[]) => void;
                args[callbackIndex] = (...values: unknown[]) => {
                    const result = values[1] as { rowCount?: number | null } | undefined;
                    finish(values[0], result?.rowCount);
                    callback(...values);
                };
            }
            const runQuery = () => {
                start = performance.now();
                try {
                    const result = Reflect.apply(originalQuery, client, args) as
                        Promise<{ rowCount?: number | null }> | undefined;
                    if (callbackIndex === -1 && result && typeof result.then === "function") {
                        return result.then((value) => {
                            finish(null, value.rowCount);
                            return value;
                        }, (error: unknown) => {
                            finish(error);
                            throw error;
                        });
                    }
                    return result;
                } catch (error) {
                    finish(error);
                    throw error;
                }
            };
            if (!table || !operations.has(operation) || ["BEGIN", "COMMIT", "ROLLBACK"].includes(operation)) {
                return runQuery();
            }
            // The marker uses the original method to avoid recursive logging.
            // Await it before the application statement: pg@9 will reject a
            // second query while the first is still executing.
            const mark = async () => {
                try { await Reflect.apply(originalQuery, client,
                    [tableRequestMarker, [operation, table, purpose]]); }
                catch { /* Observability must not stop the application query. */ }
            };
            if (callbackIndex !== -1) {
                const callback = args[callbackIndex] as (...values: unknown[]) => void;
                void mark().then(() => {
                    try { runQuery(); }
                    catch (error) { callback(error); }
                });
                return;
            }
            return mark().then(runQuery);
        }) as typeof client.query;
    });
}
