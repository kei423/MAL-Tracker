import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createApp } from "../dist/app.js";

test("ranking HTTP route uses the MAL client and validates user and ranked nodes", async () => {
    const statements = [], calls = [];
    let malformed = false;
    const client = { async query(sql) { statements.push(sql); return { rows: [] }; }, release() {} };
    const pool = { async connect() { return client; } };
    const mal = { async request(db, userId, path) {
        assert.equal(db, client);
        calls.push({ userId, path });
        const params = new URL(path, 'https://api.myanimelist.net').searchParams;
        const limit = Number(params.get('limit')), offset = Number(params.get('offset'));
        return Response.json({ data: Array.from({ length: limit }, (_, index) => ({ node: {
            id: offset + index + 1, title: `Show ${offset + index + 1}`, num_episodes: malformed ? -1 : 12,
        } })) });
    } };
    const server = createApp(pool, mal).listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const base = `http://127.0.0.1:${server.address().port}`;
        const response = await fetch(base + "/api/extension/anime/ranking?userId=7");
        assert.equal(response.status, 200);
        const { data, paging } = await response.json();
        assert.deepEqual(paging, { limit: 100, offset: 0 });
        assert.equal(data.length, 100);
        assert.equal(data[0].node.id, 1);
        assert.equal(data[99].node.id, 100);
        assert.equal(calls[0].userId, "7");
        const path = new URL(calls[0].path, "https://api.myanimelist.net");
        assert.equal(path.pathname, "/v2/anime/ranking");
        assert.equal(path.searchParams.get("ranking_type"), "all");
        assert.equal(path.searchParams.get("limit"), "100");
        assert.deepEqual(statements, ["BEGIN", "COMMIT"]);

        const invalid = await fetch(base + "/api/extension/anime/ranking?userId=invalid");
        assert.equal(invalid.status, 400);
        await invalid.text();
        assert.equal(calls.length, 1);
        const paged = await fetch(base + "/api/extension/anime/ranking?userId=7&limit=150&offset=100");
        assert.equal(paged.status, 200);
        const pagedBody = await paged.json();
        assert.deepEqual(pagedBody.paging, { limit: 150, offset: 100 });
        const pagedData = pagedBody.data;
        assert.equal(pagedData.length, 150);
        assert.equal(pagedData[0].node.id, 101);
        assert.equal(pagedData[149].node.id, 250);
        for (const paging of ['limit=501', 'offset=-1', 'limit=1.5', 'offset=5001']) {
            const badPage = await fetch(base + '/api/extension/anime/ranking?userId=7&' + paging);
            assert.equal(badPage.status, 400);
            await badPage.text();
        }
        assert.equal(calls.length, 2, 'Invalid pagination must not reach MAL');
        malformed = true;
        const badRanking = await fetch(base + "/api/extension/anime/ranking?userId=7");
        assert.equal(badRanking.status, 502);
        await badRanking.text();
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
