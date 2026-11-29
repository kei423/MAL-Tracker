import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { performance } from "node:perf_hooks";
import type { RequestHandler } from "express";

const context = new AsyncLocalStorage<{ request_id: string; health_check: boolean }>();
const instance = hostname();
export type TrafficEvent = Record<string, string | number | boolean | null>;

export function trafficContext() {
    return context.getStore();
}

export function logTraffic(event: TrafficEvent) {
    const status = typeof event.status === "number" ? event.status : 0;
    const level = status >= 500 || event.outcome === "network_error" ? "error"
        : status >= 400 || event.outcome === "deferred" ? "warn" : "info";
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), level, service: "tracker-api", instance,
        request_id: context.getStore()?.request_id ?? null, health_check: false, ...event }));
}

// Never retain query strings, bodies, or headers.
function pathOnly(path: string) {
    return path.split("?")[0].replace(/[\r\n\x00-\x1f]/g, "").slice(0, 256);
}

export const trafficLogging: RequestHandler = (req, res, next) => {
    const suppliedId = req.get("X-Request-ID");
    const request_id = suppliedId && /^[a-zA-Z0-9_-]{1,64}$/.test(suppliedId) ? suppliedId : randomUUID();
    // Mounted Express routers temporarily trim req.url while sending a response.
    const path = pathOnly(req.path);
    const health_check = path === "/api/db/health";
    context.run({ request_id, health_check }, () => {
        const start = performance.now();
        res.setHeader("X-Request-ID", request_id);
        res.setHeader("X-Tracker-Instance", instance);
        logTraffic({ event: "http.request", direction: "inbound", method: req.method,
            path, health_check });
        let logged = false;
        const finish = (aborted: boolean) => {
            if (logged) return;
            logged = true;
            // EventEmitter callbacks can run outside the request's async context.
            context.run({ request_id, health_check }, () => {
                const length = Number(res.getHeader("content-length"));
                logTraffic({ event: "http.response", direction: "outbound", method: req.method,
                    path, status: aborted ? 499 : res.statusCode,
                    duration_ms: Math.round((performance.now() - start) * 100) / 100,
                    response_bytes: Number.isSafeInteger(length) && length >= 0 ? length : null,
                    aborted, health_check });
            });
        };
        res.once("finish", () => finish(false));
        res.once("close", () => finish(!res.writableFinished));
        next();
    });
};

export async function logOutboundHttp(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response> {
    const target = new URL(url);
    const start = performance.now();
    const method = init.method ?? "GET";
    const path = pathOnly(target.pathname);
    const fields = { event: "http.client", direction: "outbound", target: target.hostname,
        method, path, activity: method === "GET" && /^\/v2\/anime(?:\/\d+)?$/.test(path) ? "name_check" : "mal_api" };
    try {
        const response = await fetcher(url, init);
        logTraffic({ ...fields, status: response.status, outcome: response.ok ? "ok" : "error",
            duration_ms: Math.round((performance.now() - start) * 100) / 100 });
        return response;
    } catch (error) {
        // Raw network errors can embed URLs, credentials, or response bodies.
        logTraffic({ ...fields, status: 0, outcome: "network_error",
            duration_ms: Math.round((performance.now() - start) * 100) / 100 });
        throw error;
    }
}
