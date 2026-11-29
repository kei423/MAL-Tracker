import assert from "node:assert/strict";
import { test } from "node:test";
import { TrackerBridge } from "../extension/tracker.js";

function harness(numEpisodes = 12, episode = "Episode 12") {
  const data = {
    trackerSettings: { userId: "1", malUserId: "1001", enabled: true },
    trackerPermissions: { "1001": { version: 1, userId: "1", malUserId: "1001", allowed: true } },
    trackerMappings: { "1001:show": { malAnimeId: 5114, title: "Show", numEpisodes, source: "manual" } },
  };
  const storage = {
    async get(keys) {
      return structuredClone(Object.fromEntries((Array.isArray(keys) ? keys : [keys])
        .filter((key) => key in data).map((key) => [key, data[key]])));
    },
    async set(values) { Object.assign(data, structuredClone(values)); },
  };
  const requests = [];
  let offline = false;
  const fetcher = async (url, init) => {
    if (offline) throw new Error("Offline");
    assert.equal(new URL(url).pathname, "/api/extension/progress");
    requests.push(JSON.parse(init.body));
    return Response.json({ saved: true });
  };
  let bridge = new TrackerBridge(storage, fetcher);
  return { data, requests,
    observe(currentTime, selectedEpisode = episode) {
      return bridge.run(() => bridge.observe({ title: "Show", episode: selectedEpisode, currentTime, duration: 1000 },
        "https://anikototv.bz/watch/show/ep-12"));
    },
    restart() { bridge = new TrackerBridge(storage, fetcher); },
    setOffline(value) { offline = value; },
  };
}

test("90% and ended reports save an episode once, including after a worker restart", async () => {
  for (const [numEpisodes, episode, watchStatus] of [[12, "Episode 11", "watching"], [12, "Episode 12", "completed"], [0, "Episode 12", "watching"]]) {
    const page = harness(numEpisodes, episode);
    await page.observe(899);
    assert.equal(page.requests.length, 0);
    await Promise.all([page.observe(900), page.observe(950), page.observe(1000)]);
    assert.equal(page.requests.length, 1);
    assert.equal(page.requests[0].watchStatus, watchStatus);
    page.restart();
    await page.observe(1000);
    assert.equal(page.requests.length, 1);
  }
});

test("first report beyond 90% saves once and the next episode can still save", async () => {
  const page = harness();
  await page.observe(1000, "Episode 10");
  await page.observe(1000, "Episode 10");
  await page.observe(950, "Episode 11");
  assert.deepEqual(page.requests.map((item) => item.episode), [10, 11]);
});

test("learning the episode total cannot save an already sent episode again", async () => {
  const page = harness(0);
  await page.observe(900);
  page.data.trackerMappings["1001:show"].numEpisodes = 12;
  page.restart();
  await page.observe(1000);
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].watchStatus, "watching");
  assert.deepEqual(page.data.trackerOutbox, {});
});

test("an unsent update can retry as completed without duplicating the episode", async () => {
  const page = harness(0);
  page.setOffline(true);
  await page.observe(900);
  assert.equal(page.requests.length, 0);
  assert.equal(Object.values(page.data.trackerOutbox)[0].watchStatus, "watching");
  page.data.trackerMappings["1001:show"].numEpisodes = 12;
  page.data.trackerRetryAt = 0;
  page.setOffline(false);
  page.restart();
  await page.observe(950);
  await page.observe(1000);
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].watchStatus, "completed");
  assert.deepEqual(page.data.trackerOutbox, {});
});
