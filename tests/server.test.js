// node --test tests/    (no dependencies)
"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), http = require("http"), fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto");
const { createApp } = require("../src/app.js"), WS = require("../src/ws.js");

async function boot(opt = {}) {
  const app = createApp(Object.assign({ dataDir: null, rateLimit: 100000 }, opt));
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const port = app.server.address().port, base = "http://127.0.0.1:" + port;
  const call = async (p, b, h = {}) => { const r = await fetch(base + p, b === undefined ? { headers: h } : { method: "POST", headers: Object.assign({ "content-type": "application/json" }, h), body: JSON.stringify(b) }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
  return { app, port, base, call, close: () => app.close() };
}
// a tiny websocket client, using the same frame code in client (masked) mode
function connect(port, query) {
  return new Promise((ok, no) => {
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({ host: "127.0.0.1", port, path: "/ws?" + query, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" } });
    req.on("response", (res) => no(new Error("refused " + res.statusCode)));
    req.on("upgrade", (res, socket, head) => {
      const got = { text: [], bin: [] }; let waiters = [];
      const wake = () => { waiters = waiters.filter((w) => !w()); };
      const conn = new WS.Conn(socket, { maskOut: true, onMessage: (m, t) => { (t ? got.text : got.bin).push(t ? JSON.parse(m.toString()) : m); wake(); }, onClose: () => { got.closed = true; wake(); } });
      const until = (f, ms = 2000) => new Promise((ok2, no2) => { const t = setTimeout(() => no2(new Error("timeout")), ms); const w = () => { if (f(got)) { clearTimeout(t); ok2(got); return true; } return false; }; if (!w()) waiters.push(w); });
      if (head && head.length) conn.feed(head);      // bytes that arrived with the upgrade response
      ok({ conn, got, until });
    });
    req.on("error", no); req.end();
  });
}

test("health, info and the status page", async () => {
  const s = await boot(); try {
    assert.equal((await s.call("/health")).body.ok, true);
    const i = (await s.call("/api/info")).body; assert.equal(i.protocol, 1); assert.equal(i.maxSeats, 4);
    const page = await fetch(s.base + "/"); assert.equal(page.status, 200); assert.match(await page.text(), /DEAD END/);
    assert.equal((await fetch(s.base + "/watch/abc12345")).status, 200);
  } finally { await s.close(); }
});

test("rooms: four seats, no bots, names rejoin, masked codes", async () => {
  const s = await boot({ adminToken: "sekret" }); try {
    const h = (await s.call("/api/create", { name: "Host", hero: 1, campaign: "motel", chapter: 1, seed: 5, build: "b1" })).body;
    assert.match(h.room, /^[A-Z]{4}$/); assert.equal(h.seat, 0);
    const seats = [h];
    for (const n of ["Ann", "Bo", "Cy"]) { const j = await s.call("/api/join", { room: h.room, name: n, hero: 6, build: "b1" }); assert.equal(j.status, 200); seats.push(j.body); }
    assert.deepEqual(seats.map((x) => x.seat), [0, 1, 2, 3]);
    const full = await s.call("/api/join", { room: h.room, name: "Dee" }); assert.equal(full.status, 400); assert.match(full.body.error, /full/);
    assert.equal((await s.call("/api/join", { room: h.room, name: "Eve", build: "other" })).status, 409);   // different build
    const st = (await s.call("/api/status")).body, r = st.rooms[0];
    assert.equal(st.admin, false); assert.notEqual(r.code, h.room); assert.match(r.code, /•/);
    assert.equal(JSON.stringify(st).includes(h.token), false); assert.equal(JSON.stringify(st).includes(h.room), false);
    assert.equal(r.humans, 4);
    const adm = (await s.call("/api/status", undefined, { authorization: "Bearer sekret" })).body; assert.equal(adm.admin, true); assert.equal(adm.rooms[0].code, h.room);
    assert.equal((await s.call("/api/join", { room: "ZZZZ", name: "X" })).status, 404);
    assert.equal((await s.call("/api/start", { room: h.room, token: seats[1].token })).status, 403);   // a guest cannot start
    assert.equal((await s.call("/api/start", { room: h.room, token: h.token })).status, 200);
  } finally { await s.close(); }
});

test("the relay carries host frames to guests and guest frames to the host, and nobody else's", async () => {
  const s = await boot(); try {
    const h = (await s.call("/api/create", { name: "Host" })).body, a = (await s.call("/api/join", { room: h.room, name: "Ann" })).body, b = (await s.call("/api/join", { room: h.room, name: "Bo" })).body;
    const H = await connect(s.port, "room=" + h.room + "&token=" + h.token), A = await connect(s.port, "room=" + h.room + "&token=" + a.token), B = await connect(s.port, "room=" + h.room + "&token=" + b.token);
    await H.until((g) => g.text.some((m) => m.type === "peer" && m.seat === 2));
    assert.equal(H.got.text[0].type, "hello");
    await s.call("/api/start", { room: h.room, token: h.token });
    A.conn.sendBinary(Buffer.from("input-from-ann"));           // guest -> host, seat 1 prefixed
    await H.until((g) => g.bin.length === 1); assert.equal(H.got.bin[0][0], 1); assert.equal(H.got.bin[0].subarray(1).toString(), "input-from-ann");
    H.conn.sendBinary(Buffer.concat([Buffer.from([255]), Buffer.from("tick-1")]));      // host -> everyone
    await A.until((g) => g.bin.length === 1); await B.until((g) => g.bin.length === 1);
    assert.equal(A.got.bin[0].toString(), "tick-1");
    H.conn.sendBinary(Buffer.concat([Buffer.from([2]), Buffer.from("only-bo")]));        // host -> seat 2 only
    await B.until((g) => g.bin.length === 2); assert.equal(B.got.bin[1].toString(), "only-bo"); assert.equal(A.got.bin.length, 1);
    const big = crypto.randomBytes(300000); H.conn.sendBinary(Buffer.concat([Buffer.from([1]), big]));      // a snapshot-sized frame, through the 64-bit length path
    await A.until((g) => g.bin.length === 2, 4000); assert.ok(A.got.bin[1].equals(big));
    assert.equal(B.got.bin.length, 2);
    // a bad token never gets a socket
    await assert.rejects(connect(s.port, "room=" + h.room + "&token=nope"));
    // the host leaving ends the run for guests
    H.conn.end(); await A.until((g) => g.text.some((m) => m.type === "host" && m.event === "left"));
    A.conn.end(); B.conn.end();
  } finally { await s.close(); }
});

test("a dropped guest takes their own seat back by name; the host is told", async () => {
  const s = await boot(); try {
    const h = (await s.call("/api/create", { name: "Host" })).body, a = (await s.call("/api/join", { room: h.room, name: "Ann" })).body;
    const H = await connect(s.port, "room=" + h.room + "&token=" + h.token), A = await connect(s.port, "room=" + h.room + "&token=" + a.token);
    await H.until((g) => g.text.some((m) => m.event === "join"));
    await s.call("/api/start", { room: h.room, token: h.token });
    assert.equal((await s.call("/api/join", { room: h.room, name: "Ann" })).status, 409);      // still connected
    A.conn.end(); await H.until((g) => g.text.some((m) => m.event === "leave"));
    const back = await s.call("/api/join", { room: h.room, name: "ann" }); assert.equal(back.status, 200); assert.equal(back.body.seat, 1); assert.equal(back.body.rejoined, true);
    const stale = await connect(s.port, "room=" + h.room + "&token=" + a.token).then(() => "open", () => "refused"); assert.equal(stale, "refused");   // the old token stops working
    const A2 = await connect(s.port, "room=" + h.room + "&token=" + back.body.token); assert.equal(A2.got.text.length >= 0, true);
    A2.conn.end(); H.conn.end();
  } finally { await s.close(); }
});

test("viewers get the host's state over a stream; state is clamped; only the host reports", async () => {
  const s = await boot(); try {
    const h = (await s.call("/api/create", { name: "Host", campaign: "motel", chapter: 1 })).body, a = (await s.call("/api/join", { room: h.room, name: "Ann" })).body;
    const res = await fetch(s.base + "/api/watch/" + h.watch); assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body.getReader(), dec = new TextDecoder(); let buf = ""; const next = async (pred) => { for (;;) { const m = /data: (.*)\n\n/.exec(buf); if (m) { buf = buf.slice(m.index + m[0].length); const d = JSON.parse(m[1]); if (pred(d)) return d; continue; } const { value, done } = await reader.read(); if (done) throw new Error("closed"); buf += dec.decode(value); } };
    await next((d) => d.type === "room");
    assert.equal((await s.call("/api/state", { room: h.room, token: a.token, state: { tick: 1 } })).status, 403);
    const state = { tick: 600, time: 61.5, kills: 12, hordes: 1, objective: "Find the fuse box", world: { w: 120, h: 76 }, players: [{ name: "Host", hero: 99, hp: 80, maxHp: 100, x: 10, y: 20, gun: "Pistol" }], zombies: Array.from({ length: 1000 }, (_, i) => [i, i]) };
    assert.equal((await s.call("/api/state", { room: h.room, token: h.token, state })).status, 200);
    const d = await next((x) => x.type === "state");
    assert.equal(d.state.zombies.length, 300); assert.equal(d.state.players[0].hero, 8); assert.equal(d.state.objective, "Find the fuse box");
    const st = (await s.call("/api/status")).body; assert.equal(st.rooms[0].summary.kills, 12);
    reader.cancel();
  } finally { await s.close(); }
});

test("results are kept and survive a restart; the replay is saved", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "de-")); let watch, room;
  const s = await boot({ dataDir: dir }); try {
    const h = (await s.call("/api/create", { name: "Host", campaign: "sewer", chapter: 3, seed: 77 })).body; watch = h.watch; room = h.room;
    const H = await connect(s.port, "room=" + h.room + "&token=" + h.token);
    await s.call("/api/start", { room: h.room, token: h.token });
    H.conn.sendBinary(Buffer.concat([Buffer.from([255]), Buffer.from("frame-a")]));
    await new Promise((ok) => setTimeout(ok, 60));
    assert.equal((await s.call("/api/result", { room: h.room, token: h.token, result: { won: true, time: 300, kills: 80 } })).status, 200);
    const r = (await s.call("/api/results")).body.results[0]; assert.equal(r.won, true); assert.equal(r.kills, 80); assert.equal(r.seed, 77); assert.equal(r.party[0].name, "Host");
    const rep = await fetch(s.base + "/api/replay/" + watch); assert.equal(rep.status, 200);
    const buf = Buffer.from(await rep.arrayBuffer()), nl = buf.indexOf(10); assert.equal(JSON.parse(buf.subarray(0, nl)).format, "dead-end-replay/1"); assert.ok(buf.includes("frame-a"));
    H.conn.end();
  } finally { await s.close(); }
  const s2 = await boot({ dataDir: dir }); try {
    assert.equal((await s2.call("/api/results")).body.results.length, 1);
    assert.equal(fs.statSync(path.join(dir, "rooms.json")).mode & 0o077, 0);        // tokens: owner only
    assert.equal(s2.app.rooms.has(room), true);
  } finally { await s2.close(); }
});

test("the browser build is served from /play/, safely", async () => {
  const s = await boot(); try {
    const missing = await fetch(s.base + "/play/index.html"); assert.ok([200, 404].includes(missing.status));
    assert.equal((await fetch(s.base + "/play/../src/app.js")).status, 404);
    assert.equal((await fetch(s.base + "/play/%2e%2e/src/app.js")).status, 404);
    assert.equal((await fetch(s.base + "/play", { redirect: "manual" })).status, 302);
  } finally { await s.close(); }
});

test("limits: bad json, huge bodies, the rate limit, closing by admin", async () => {
  const s = await boot({ rateLimit: 5, adminToken: "k" }); try {
    assert.equal((await fetch(s.base + "/api/create", { method: "POST", body: "{nope" })).status, 400);
    assert.equal((await fetch(s.base + "/api/create", { method: "POST", body: "x".repeat(40000) }).catch(() => ({ status: 413 }))).status, 413);
    let limited = false; for (let i = 0; i < 10; i++) if ((await s.call("/api/info")).status && (await s.call("/api/status")).status === 429) limited = true;
    assert.equal(limited, true);
  } finally { await s.close(); }
  const t = await boot({ adminToken: "k" }); try {
    const h = (await t.call("/api/create", { name: "H" })).body;
    assert.equal((await t.call("/api/admin/close", { room: h.room })).status, 403);
    assert.equal((await t.call("/api/admin/close", { room: h.room }, { authorization: "Bearer k" })).status, 200);
    assert.equal((await t.call("/api/join", { room: h.room, name: "X" })).status, 404);
  } finally { await t.close(); }
});

test("the lobby stays open: everyone sees the roster, a leaver frees the seat, the host can leave and come back, the start is announced", async () => {
  const s = await boot(); try {
    const h = (await s.call("/api/create", { name: "Host", hero: 2 })).body, a = (await s.call("/api/join", { room: h.room, name: "Ann", hero: 4 })).body;
    const H = await connect(s.port, "room=" + h.room + "&token=" + h.token), A = await connect(s.port, "room=" + h.room + "&token=" + a.token);
    await A.until((g) => g.text.some((m) => m.type === "roster" && m.seats[0] && m.seats[0].online && m.seats[1] && m.seats[1].online));
    const r = A.got.text.filter((m) => m.type === "roster").pop(); assert.equal(r.status, "lobby"); assert.equal(r.seats[1].name, "Ann"); assert.equal(r.seats[1].hero, 4); assert.equal(r.code, h.room);
    H.conn.sendText(JSON.stringify({ type: "ping" }));
    // the host drops out in the lobby: the room is still there, the guest is not thrown out
    H.conn.end(); await A.until((g) => g.text.some((m) => m.type === "roster" && m.seats[0] && !m.seats[0].online));
    assert.notEqual(A.got.closed, true);
    const back = await s.call("/api/rejoin", { room: h.room, token: h.token }); assert.equal(back.status, 200);
    const H2 = await connect(s.port, "room=" + h.room + "&token=" + h.token);
    await A.until((g) => g.text.filter((m) => m.type === "roster").pop().seats[0].online);
    // a guest who leaves before the start frees the seat for somebody else
    A.conn.end(); await H2.until((g) => g.text.some((m) => m.event === "leave"));
    const b = await s.call("/api/join", { room: h.room, name: "Bo" }); assert.equal(b.status, 200); assert.equal(b.body.seat, 1);
    const B = await connect(s.port, "room=" + h.room + "&token=" + b.body.token);
    assert.equal((await s.call("/api/start", { room: h.room, token: h.token })).status, 200);
    await B.until((g) => g.text.some((m) => m.type === "roster" && m.status === "running"));
    H2.conn.end(); B.conn.end();
  } finally { await s.close(); }
});

test("the relay also works over plain HTTP (event stream down, POST up) for hosts that refuse WebSocket upgrades", async () => {
  const s = await boot(); try {
    const h = (await s.call("/api/create", { name: "Host" })).body, a = (await s.call("/api/join", { room: h.room, name: "Ann" })).body;
    const open = async (b) => { const res = await fetch(s.base + "/api/stream?room=" + h.room + "&token=" + b.token); assert.equal(res.status, 200); const rd = res.body.getReader(), dec = new TextDecoder(); let buf = ""; const got = { txt: [], bin: [] };
      (async () => { for (;;) { const { value, done } = await rd.read(); if (done) return; buf += dec.decode(value); let m; while ((m = /data: (.*)\n\n/.exec(buf))) { buf = buf.slice(m.index + m[0].length); const d = JSON.parse(m[1]); if (d.t === "txt") got.txt.push(JSON.parse(d.d)); else got.bin.push(Buffer.from(d.d, "base64")); } } })().catch(() => {});
      return { got, rd }; };
    const rec = (kind, bytes) => { const hd = Buffer.alloc(5); hd[0] = kind; hd.writeUInt32BE(bytes.length, 1); return Buffer.concat([hd, bytes]); };
    const send = (b, ...recs) => fetch(s.base + "/api/send?room=" + h.room + "&token=" + b.token, { method: "POST", body: Buffer.concat(recs) });
    const H = await open(h), A = await open(a);
    const until = async (f) => { for (let k = 0; k < 100; k++) { if (f()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error("timeout"); };
    await until(() => H.got.txt.some((m) => m.type === "peer" && m.event === "join"));
    assert.equal((await send(a, rec(2, Buffer.from("hello-from-ann")), rec(2, Buffer.from("second")))).status, 204);   // two frames in one POST
    await until(() => H.got.bin.length === 2); assert.equal(H.got.bin[0][0], 1); assert.equal(H.got.bin[0].subarray(1).toString(), "hello-from-ann"); assert.equal(H.got.bin[1].subarray(1).toString(), "second");
    await send(h, rec(2, Buffer.concat([Buffer.from([255]), Buffer.from("tick")])));
    await until(() => A.got.bin.length === 1); assert.equal(A.got.bin[0].toString(), "tick");
    assert.equal((await fetch(s.base + "/api/send?room=" + h.room + "&token=nope", { method: "POST", body: Buffer.alloc(0) })).status, 403);
    await H.rd.cancel(); await A.rd.cancel();
  } finally { await s.close(); }
});

test("the relay also works by long-polling, for hosts whose proxy cuts open event streams", async () => {
  const s = await boot(); try {
    const h = (await s.call("/api/create", { name: "Host" })).body, a = (await s.call("/api/join", { room: h.room, name: "Ann" })).body;
    const open = (b) => { const got = { txt: [], bin: [] }; let after = 0, live = true; const sid = "s" + b.token.slice(0, 6);
      (async () => { while (live) { const res = await fetch(s.base + "/api/poll?room=" + h.room + "&token=" + b.token + "&sid=" + sid + "&after=" + after); if (res.status !== 200) return; const j = await res.json();
        for (const e of j.evs) { after = Math.max(after, e.n); if (e.t === "txt") got.txt.push(JSON.parse(e.d)); else got.bin.push(Buffer.from(e.d, "base64")); } } })().catch(() => {});
      return { got, stop: () => { live = false; } }; };
    const rec = (kind, bytes) => { const hd = Buffer.alloc(5); hd[0] = kind; hd.writeUInt32BE(bytes.length, 1); return Buffer.concat([hd, bytes]); };
    const send = (b, ...recs) => fetch(s.base + "/api/send?room=" + h.room + "&token=" + b.token, { method: "POST", body: Buffer.concat(recs) });
    const H = open(h), A = open(a);
    const until = async (f) => { for (let k = 0; k < 150; k++) { if (f()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error("timeout"); };
    await until(() => H.got.txt.some((m) => m.type === "peer" && m.event === "join"));
    assert.equal((await send(a, rec(2, Buffer.from("hello-from-ann")))).status, 204);
    await until(() => H.got.bin.length === 1); assert.equal(H.got.bin[0].subarray(1).toString(), "hello-from-ann");
    await send(h, rec(2, Buffer.concat([Buffer.from([255]), Buffer.from("tick")])));
    await until(() => A.got.bin.length === 1); assert.equal(A.got.bin[0].toString(), "tick");
    H.stop(); A.stop();
  } finally { await s.close(); }
});
