import assert from "node:assert/strict";
import { test } from "node:test";
import { clearAnimeList } from "../dist/clear-anime-list.js";
import { MalError } from "../dist/mal.js";
import { parseClearListArgs } from "../dist/clear-list-options.js";

const account = { userId: "7", malUserId: "1001" };
const entries = [11, 22, 33].map(id => ({ node: { id, title: `Show ${id}` },
    list_status: { status: "watching", num_episodes_watched: 1 } }));

function harness({ mismatch = false, busy = false, failAt = 0, remaining = [], listEntries = entries } = {}) {
    const queries = [], events = [], deletes = [], pauses = [];
    let reads = 0, released;
    const client = {
        async query(sql, values = []) {
            queries.push({ sql, values }); events.push(sql);
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: !busy }] };
            if (sql.includes('SELECT u.mal_user_id')) return { rows: [{ mal_user_id: mismatch ? "9999" : "1001", reauth_required: false }] };
            return { rows: [], rowCount: 0 };
        },
        release(broken) { released = broken; },
    };
    const pool = { async connect() { return client; } };
    const mal = {
        async fetchAnimeList(db, userId) {
            assert.equal(db, client); assert.equal(userId, "7");
            return reads++ === 0 ? listEntries : remaining;
        },
        async request(db, userId, path, init) {
            assert.equal(db, client); assert.equal(userId, "7");
            assert.equal(init.method, "DELETE");
            deletes.push(path); events.push("REMOTE DELETE");
            if (deletes.length === failAt) throw new MalError("MAL API request failed (HTTP 429)", true, false, 60);
            return new Response(null, { status: 204 });
        },
    };
    const sleep = async milliseconds => {
        assert.equal(events.at(-1), 'COMMIT', 'Delete pauses must occur outside transactions');
        pauses.push(milliseconds); events.push('DELETE PAUSE');
    };
    return { pool, mal, queries, events, deletes, pauses, sleep, get released() { return released; } };
}

test("clears only the current account and cancels old jobs before remote deletion", async () => {
    const h = harness();
    assert.deepEqual(await clearAnimeList(h.pool, account, h.mal, { log() {}, sleep: h.sleep, deleteIntervalMs: 2000 }), { total: 3, deleted: 3, dryRun: false });
    assert.deepEqual(h.pauses, [2000, 2000], 'Pause between deletes only, not before the first or after the last');
    assert.deepEqual(h.deletes, entries.map(entry => `/v2/anime/${entry.node.id}/my_list_status`));
    const cancel = h.events.findIndex(event => event.startsWith('UPDATE sync_jobs'));
    assert.ok(cancel >= 0 && cancel < h.events.indexOf('REMOTE DELETE'));
    assert.equal(h.events[cancel + 1], 'COMMIT', 'Cancellation must survive a later failure');
    for (const query of h.queries.filter(query => /^(UPDATE|DELETE)/.test(query.sql))) {
        assert.equal(query.values[0], '7');
        assert.match(query.sql, /WHERE user_id = \$1/);
        assert.doesNotMatch(query.sql, /DELETE FROM (users|anime|transactions|sync_jobs)\b/);
    }
    assert.deepEqual(h.queries.filter(query => query.sql.includes('pg_try_advisory_lock')).map(query => query.values[0]),
        ['mal-list:7', 'mal-user:7']);
    assert.deepEqual(h.queries.filter(query => query.sql.includes('pg_advisory_unlock')).map(query => query.values[0]),
        ['mal-user:7', 'mal-list:7']);
    assert.equal(h.released, false);
});

test("dry run enumerates remote entries without deleting or cancelling anything", async () => {
    const h = harness();
    const result = await clearAnimeList(h.pool, account, h.mal, { dryRun: true, log() {}, sleep: h.sleep });
    assert.equal(result.total, 3);
    assert.equal(result.deleted, 0);
    assert.deepEqual(h.deletes, []);
    assert.deepEqual(h.pauses, []);
    assert.ok(!h.queries.some(query => /^(UPDATE|DELETE)/.test(query.sql)));
});

test("rejects a stale account or busy sync before any remote access", async () => {
    for (const settings of [{ mismatch: true }, { busy: true }]) {
        const h = harness(settings);
        h.mal.fetchAnimeList = async () => assert.fail('Must not access another or busy account');
        await assert.rejects(clearAnimeList(h.pool, account, h.mal, { log() {}, sleep: h.sleep }), /no longer matches|busy syncing/);
        assert.deepEqual(h.deletes, []);
    }
});

test("stops after a rate-limit error and keeps previous deletions and cancellation", async () => {
    const h = harness({ failAt: 2 });
    await assert.rejects(clearAnimeList(h.pool, account, h.mal, { log() {}, sleep: h.sleep }), /Removed 1\/3 remote entries/);
    assert.equal(h.deletes.length, 2);
    assert.equal(h.pauses.length, 1, 'Do not continue pacing or deleting after a failure');
    assert.equal(h.queries.filter(query => query.sql.startsWith('DELETE FROM progress')).length, 1);
    assert.ok(!h.queries.some(query => query.sql.startsWith('DELETE FROM progress') && query.values.length === 1));
    assert.equal(h.queries.filter(query => query.sql.includes('pg_advisory_unlock')).length, 2);
});

test("does not report an empty list when final verification finds entries", async () => {
    const h = harness({ remaining: [entries[0]] });
    await assert.rejects(clearAnimeList(h.pool, account, h.mal, { log() {}, sleep: h.sleep }), /1 entries remain on MAL/);
    assert.ok(!h.queries.some(query => query.sql.startsWith('DELETE FROM progress') && query.values.length === 1));
});

test("deletion spacing can be set independently through environment or CLI", async () => {
    assert.equal(parseClearListArgs([], {}).deleteIntervalMs, 2000);
    assert.equal(parseClearListArgs([], { MAL_DELETE_INTERVAL_MS: '4000' }).deleteIntervalMs, 4000);
    const options = parseClearListArgs(['--delay-ms', '5000'], { MAL_DELETE_INTERVAL_MS: '4000' });
    assert.equal(options.deleteIntervalMs, 5000);
    const h = harness();
    await clearAnimeList(h.pool, account, h.mal, { ...options, log() {}, sleep: h.sleep });
    assert.deepEqual(h.pauses, [5000, 5000]);
    for (const args of [['--delay-ms'], ['--delay-ms', '0'], ['--delay-ms', '-1'],
        ['--delay-ms', '1.5'], ['--delay-ms', '60001'], ['--user-id', '8']]) {
        assert.throws(() => parseClearListArgs(args, {}));
    }
    const invalid = harness();
    await assert.rejects(clearAnimeList(invalid.pool, account, invalid.mal, { deleteIntervalMs: 0 }), /Delete interval/);
    assert.deepEqual(invalid.queries, []);
});

test("pauses for 15 seconds after every 50 remote deletions", async () => {
    const listEntries = Array.from({ length: 51 }, (_, index) => ({
        node: { id: index + 1, title: `Show ${index + 1}` },
        list_status: { status: "watching", num_episodes_watched: 1 },
    }));
    const h = harness({ listEntries });
    await clearAnimeList(h.pool, account, h.mal, { log() {}, sleep: h.sleep, deleteIntervalMs: 2000 });
    assert.equal(h.deletes.length, 51);
    assert.deepEqual(h.pauses, [...Array(49).fill(2000), 15000]);
});
