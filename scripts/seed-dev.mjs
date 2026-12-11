import "dotenv/config";
import { randomInt } from "node:crypto";
import pg from "pg";

const { Pool } = pg;
const MOCK_MAL_USER_ID = 900000001;
const TOP_ANIME_COUNT = 200;
const EPISODE_COUNT = 10;

if (process.env.NODE_ENV === "production") {
  throw new Error("Refusing to seed a production environment.");
}
if (!process.env.DB_PASSWORD) {
  throw new Error("DB_PASSWORD is missing from .env");
}
if (!process.env.MAL_CLIENT_ID) {
  throw new Error("MAL_CLIENT_ID is missing from .env; it is required to fetch the current top 200.");
}

const pool = new Pool({
  host: process.env.DB_HOST ?? "127.0.0.1",
  port: Number(process.env.DB_PORT ?? 5432),
  database: process.env.DB_NAME ?? "tracker",
  user: process.env.DB_USER ?? "tracker",
  password: process.env.DB_PASSWORD,
  application_name: "mal-tracker-seed-dev",
});

function pickRandom(items) {
  return items[randomInt(items.length)];
}

async function fetchTopAnime() {
  const url = new URL("https://api.myanimelist.net/v2/anime/ranking");
  url.search = new URLSearchParams({
    ranking_type: "all",
    limit: String(TOP_ANIME_COUNT),
    fields: "num_episodes",
  });

  const response = await fetch(url, {
    headers: { "X-MAL-CLIENT-ID": process.env.MAL_CLIENT_ID },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`MAL ranking request failed (HTTP ${response.status})`);
  }

  const body = await response.json();
  const entries = Array.isArray(body?.data) ? body.data : [];
  const anime = entries
    .map((entry) => ({
      id: entry?.node?.id,
      title: entry?.node?.title,
      episodes: entry?.node?.num_episodes,
    }))
    .filter((entry) => Number.isSafeInteger(entry.id) && entry.id > 0 &&
      typeof entry.title === "string" && entry.title.trim());

  if (anime.length < TOP_ANIME_COUNT) {
    throw new Error(`Expected ${TOP_ANIME_COUNT} ranked anime, but MAL returned ${anime.length} valid entries.`);
  }
  return anime;
}

async function seed() {
  const rankedAnime = await fetchTopAnime();
  const selected = [];
  const available = [...rankedAnime];
  while (selected.length < EPISODE_COUNT) {
    selected.push(available.splice(randomInt(available.length), 1)[0]);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const user = await client.query(
      `INSERT INTO users (mal_user_id) VALUES ($1)
       ON CONFLICT (mal_user_id) DO UPDATE SET mal_user_id = EXCLUDED.mal_user_id
       RETURNING id`,
      [MOCK_MAL_USER_ID],
    );
    const userId = user.rows[0].id;

    for (const anime of selected) {
      const episodeLimit = Number.isSafeInteger(anime.episodes) && anime.episodes > 0
        ? anime.episodes : 12;
      const episode = randomInt(1, episodeLimit + 1);
      await client.query(
        `INSERT INTO anime (mal_anime_id, title) VALUES ($1, $2)
         ON CONFLICT (mal_anime_id) DO UPDATE SET title = EXCLUDED.title`,
        [anime.id, anime.title.trim()],
      );
      await client.query(
        `INSERT INTO progress (user_id, mal_anime_id, episode, watch_status, version)
         VALUES ($1, $2, $3, 'watching', 1)
         ON CONFLICT (user_id, mal_anime_id) DO UPDATE SET
           episode = EXCLUDED.episode, watch_status = EXCLUDED.watch_status,
           version = progress.version + 1, updated_at = now()`,
        [userId, anime.id, episode],
      );
    }
    await client.query("COMMIT");

    console.log(`Seeded mock MAL user ${MOCK_MAL_USER_ID} (local user ${userId}) with:`);
    for (const anime of selected) console.log(`- ${anime.title} (MAL ${anime.id})`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

try {
  await seed();
} finally {
  await pool.end();
}
