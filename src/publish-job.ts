import type { Pool } from "pg";
import { publishNextJob } from "./outbox.js";
import { openRabbitMQ } from "./rabbitmq.js";
import { logTraffic } from "./traffic.js";
import { performance } from "node:perf_hooks";

export async function publishSyncJob(pool: Pool, jobId: string): Promise<boolean> {
    const start = performance.now();
    let broker: Awaited<ReturnType<typeof openRabbitMQ>> | undefined;
    try {
        broker = await openRabbitMQ();
        const published = Boolean(await publishNextJob(pool, broker.publish, jobId));
        logTraffic({ event: "amqp.publish", direction: "outbound", target: "rabbitmq",
            outcome: published ? "confirmed" : "no_job", duration_ms: Math.round(performance.now() - start), job_id: jobId });
        return published;
    } catch {
        logTraffic({ event: "amqp.publish", direction: "outbound", target: "rabbitmq",
            outcome: "deferred", duration_ms: Math.round(performance.now() - start), job_id: jobId });
        return false;
    } finally { await broker?.close(); }
}
