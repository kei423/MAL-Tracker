import "dotenv/config";
import { Pool } from "pg";
import { logDatabaseTraffic } from "./db-traffic.js";

if (!process.env.DB_PASSWORD) {
    throw new Error("DB_PASSWORD is missing from .env");
}

const connection = {
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    database: process.env.DB_NAME ?? "tracker",
    user: process.env.DB_USER ?? "tracker",
    password: process.env.DB_PASSWORD,
};

// The server log identifies workload connections independently of API replicas.
export const pool = new Pool({ ...connection, application_name: "mal-tracker-app" });
// Probes must use a separate session so PostgreSQL metrics can exclude them.
export const healthPool = new Pool({ ...connection, application_name: "mal-tracker-health", max: 1 });
export const malRatePool = new Pool({ ...connection, application_name: "mal-tracker-limiter", max: 1,
    connectionTimeoutMillis: 5000, allowExitOnIdle: true });

logDatabaseTraffic(pool);

pool.on("error", (error) => {
    console.error("Unexpected PostgreSQL connection error:", error);
});
healthPool.on("error", () => console.error("PostgreSQL health connection failed"));
malRatePool.on("error", () => console.error("MAL request limiter connection failed"));
