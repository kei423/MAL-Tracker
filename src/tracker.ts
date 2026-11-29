import { pool } from "./db.js";
import { createApp } from "./app.js";

const host = process.env.API_HOST ?? "127.0.0.1";

createApp(pool).listen(3000, host, () => {
    console.log(`Tracker API running on http://${host}:3000`);
});
