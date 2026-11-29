import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgs, readCurrentAccount, stressOnePiece } from "../scripts/stress-one-piece.mjs";
import { saveCurrentAccount } from "../dist/current-account.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const account = { userId: "7", malUserId: "1001", reauthRequired: false };
const options = (args = []) => parseArgs(args);

test("the OAuth helper record replaces the previous account and rejects missing or corrupt state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tracker-current-account-"));
    const destination = pathToFileURL(join(directory, "current-account.json"));
    try {
        await assert.rejects(readCurrentAccount(destination), /Run npm run mal:connect/);
        await saveCurrentAccount({ userId: "7", malUserId: 1001 }, destination);
        assert.deepEqual(await readCurrentAccount(destination), { version: 1, userId: "7", malUserId: "1001" });
        await saveCurrentAccount({ userId: "8", malUserId: 2002 }, destination);
        assert.deepEqual(await readCurrentAccount(destination), { version: 1, userId: "8", malUserId: "2002" });
        await writeFile(destination, '{"version":1,"userId":"wrong","malUserId":"2002"}');
        await assert.rejects(readCurrentAccount(destination), /Invalid current account/);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test("does not query any account when the current login record is missing", async () => {
    await assert.rejects(stressOnePiece(options(), {
        readAccount: async () => { throw new Error('No current login'); },
        fetcher: async () => { assert.fail('No HTTP request should be made'); },
    }), /No current login/);
});

test("submits all 500 episodes in order through the connected-account progress route", async () => {
    const posts = [], requestIds = new Set();
    const result = await stressOnePiece(options(), { log() {}, readAccount: async () => ({ userId: "7", malUserId: "1001" }), async fetcher(url, init) {
        assert.equal(new URL(url).origin, "http://localhost:3000");
        if (url.endsWith("/accounts")) return Response.json({ accounts: [account] });
        assert.ok(url.endsWith("/api/extension/progress"));
        assert.equal(init.method, "POST");
        const body = JSON.parse(init.body);
        assert.deepEqual(body, { userId: 7, malUserId: "1001", malAnimeId: 21,
            title: "One Piece", episode: posts.length + 1, watchStatus: "watching" });
        posts.push(body);
        const id = init.headers["X-Request-ID"];
        assert.match(id, /^[a-zA-Z0-9_-]{1,64}$/);
        assert.ok(!requestIds.has(id));
        requestIds.add(id);
        return Response.json({ saved: body.episode > 100 });
    } });
    assert.equal(posts.length, 500);
    assert.equal(result.submitted, 500);
    assert.equal(result.saved, 400);
    assert.equal(result.skipped, 100);
    assert.ok([...requestIds].every(id => id.startsWith(result.runId + "-")));
});

test("dry run uses the most recently connected account even with multiple accounts", async () => {
    let requests = 0;
    const result = await stressOnePiece(options(["--dry-run"]), {
        log() {}, readAccount: async () => ({ userId: "7", malUserId: "1001" }), async fetcher(url, init) {
            requests++;
            assert.ok(url.endsWith("/accounts"));
            assert.equal(init.method, undefined);
            return Response.json({ accounts: [account, { ...account, userId: "8" }] });
        },
    });
    assert.equal(requests, 1);
    assert.equal(result.submitted, 0);
});

test("rejects missing revoked and mismatched current accounts without falling back", async () => {
    for (const accounts of [[], [{ ...account, reauthRequired: true }], [{ ...account, userId: "8" }], [{ ...account, malUserId: "2002" }]]) {
        let posts = 0;
        await assert.rejects(stressOnePiece(options(), { log() {}, readAccount: async () => ({ userId: "7", malUserId: "1001" }), async fetcher(url, init) {
            if (init.method === "POST") posts++;
            return Response.json({ accounts });
        } }), /most recently connected account is unavailable/);
        assert.equal(posts, 0);
    }
});

test("stops on an API failure and reports partial completion without replaying updates", async () => {
    let posts = 0;
    await assert.rejects(stressOnePiece(options(), { log() {}, readAccount: async () => ({ userId: "7", malUserId: "1001" }), async fetcher(url) {
        if (url.endsWith("/accounts")) return Response.json({ accounts: [account] });
        posts++;
        return posts === 3 ? Response.json({}, { status: 503 }) : Response.json({ saved: true });
    } }), /Stopped at episode 3.*HTTP 503.*2 earlier updates saved/);
    assert.equal(posts, 3);
});

test("validates arguments before making any requests", () => {
    for (const args of [["--unknown"], ["--user-id"], ["--user-id", "7"], ["--user-id", "-1"],
        ["--delay-ms", "-1"], ["--delay-ms", "1.5"], ["--base-url", "https://user:secret@example.com/"]]) {
        assert.throws(() => parseArgs(args));
    }
    assert.equal(options(["--delay-ms", "100", "--base-url", "http://localhost:3000/"]).delayMs, 100);
    assert.equal(options(["--help"]).help, true);
});
