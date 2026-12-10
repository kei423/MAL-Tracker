import type { Pool } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { malRatePool } from "./db.js";
import { MalError, MalRateLimitError } from "./mal-error.js";

export interface MalRequestLimiter {
    run(send: () => Promise<Response>): Promise<Response>;
}

function setting(name: string, fallback: number, minimum: number, maximum: number) {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
        throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
    }
    return value;
}

export const malRequestIntervalMs = () => setting("MAL_REQUEST_INTERVAL_MS", 2000, 100, 60000);
export const malRateLimitCooldownSeconds = () => setting("MAL_RATE_LIMIT_COOLDOWN_SECONDS", 60, 1, 86400);

export const malRequestChunkSize = 50;
export const malRequestChunkPauseMs = 15000;

export function retryAfterSeconds(response: Response, now = Date.now()): number {
    const header = response.headers.get("retry-after")?.trim() ?? "";
    const seconds = /^\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - now) / 1000);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0;
}

// A separate connection/transaction prevents a failed sync transaction from
// rolling back a cooldown, and avoids exhausting the main application pool.
// The singleton row coordinates all API replicas and workers using this DB.
export class PostgresMalRequestLimiter implements MalRequestLimiter {
    constructor(private pool: Pool, private interval = malRequestIntervalMs,
        private cooldown = malRateLimitCooldownSeconds,
        private chunkSize = malRequestChunkSize, private chunkPauseMs = malRequestChunkPauseMs) {}

    async run(send: () => Promise<Response>): Promise<Response> {
        const interval = this.interval();
        const cooldown = this.cooldown();
        const client = await this.pool.connect().catch(() => {
            throw new MalError("MAL request limiter database unavailable");
        });
        let broken = false;
        try {
            await client.query("BEGIN");
            await client.query("INSERT INTO mal_api_rate_limit (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
            await client.query("SELECT id FROM mal_api_rate_limit WHERE id = 1 FOR UPDATE");
            const { rows: [state] } = await client.query<{ wait_ms: number; cooldown_ms: number; chunk_requests: number }>(
                `SELECT GREATEST(0, ceil(extract(epoch FROM (next_allowed_at - clock_timestamp())) * 1000))::float8 AS wait_ms,
                        GREATEST(0, ceil(extract(epoch FROM (cooldown_until - clock_timestamp())) * 1000))::float8 AS cooldown_ms
                        ,chunk_requests
                 FROM mal_api_rate_limit WHERE id = 1`);
            if (state.cooldown_ms > 0) {
                throw new MalRateLimitError("MAL requests paused by shared rate limit cooldown", Math.ceil(state.cooldown_ms / 1000));
            }
            if (state.wait_ms > 0) await delay(state.wait_ms);

            let response: Response | undefined;
            let failure: unknown;
            try { response = await send(); }
            catch (error) { failure = error; }
            const retry = response ? retryAfterSeconds(response) : 0;
            const pause = response && [403, 429].includes(response.status) ? Math.max(cooldown, retry)
                : response?.status === 503 ? retry : 0;
            const chunkComplete = state.chunk_requests + 1 >= this.chunkSize;
            await client.query(
                `UPDATE mal_api_rate_limit SET next_allowed_at = clock_timestamp() + $1 * interval '1 millisecond',
                     cooldown_until = GREATEST(cooldown_until, clock_timestamp() + $2 * interval '1 second'),
                     chunk_requests = CASE WHEN $3 THEN 0 ELSE chunk_requests + 1 END WHERE id = 1`,
                [chunkComplete ? Math.max(interval, this.chunkPauseMs) : interval, pause, chunkComplete]);
            await client.query("COMMIT");
            if (failure) throw failure;
            return response!;
        } catch (error) {
            try { await client.query("ROLLBACK"); } catch { broken = true; }
            if (error instanceof MalError) throw error;
            // Fail closed: no direct MAL call if coordinating the gate fails.
            throw new MalError("MAL request limiter unavailable or request failed; check database migration 006");
        } finally { client.release(broken); }
    }
}

export const sharedMalRequestLimiter = new PostgresMalRequestLimiter(malRatePool);
