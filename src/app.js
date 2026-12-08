// DEAD END server (library). No dependencies.  createApp(options) -> { server, rooms, close(), flush() }
//
// What it is for (see design/multiplayer.md in the game repository: lockstep co-op, one host, up to four humans, no bots):
//   1. Rooms with invite codes, so friends do not need port forwarding: the host and the guests all dial out to here.
//   2. A relay for the lockstep traffic. The server never reads the game's frames: it forwards bytes between the host and its guests.
//   3. A viewer: the host reports a small state summary now and then; anyone can watch a room live, or read finished runs.
//   4. The browser build of the game, served at /play/.
// The game rules are NOT run here. The server is a post office, so it cannot cheat, and it cannot be out of step with the game.
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const WS = require("./ws.js");
const PROTOCOL = 1, GAME_VERSION = "dead-end/1", MAX_SEATS = 4, HEROES = 9;
const PUB = path.join(__dirname, "..", "public");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".wasm": "application/wasm", ".data": "application/octet-stream", ".txt": "text/plain", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav" };
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";

const sha = (x) => crypto.createHash("sha256").update(String(x)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const clean = (s, d) => String(s == null ? d : s).replace(/[^\w .'-]/g, "").slice(0, 16).trim() || d;
const mask = (c) => c[0] + "••" + c[3];

function createApp(opt = {}) {
  const o = Object.assign({ dataDir: null, allowedOrigins: "*", adminToken: "", maxRooms: 100, roomTtlMs: 6 * 3600e3, finishedTtlMs: 24 * 3600e3, rateLimit: 90, rateWindowMs: 10000,
    maxWatchersPerIp: 12, maxReplayBytes: 32 << 20, maxFrame: 8 << 20, relayBacklog: 16 << 20, silentMs: 45000, trustProxy: false, log: () => {} }, opt);
  const rooms = new Map(), results = [], started = Date.now(), hits = new Map(), watching = new Map(), feed = [];
  const stat = { created: 0, joins: 0, frames: 0, bytes: 0, limited: 0, sockets: 0 };
  const adminHash = o.adminToken ? sha(o.adminToken) : null;
  const origins = o.allowedOrigins === "*" ? null : String(o.allowedOrigins).split(",").map((x) => x.trim()).filter(Boolean);
  const ev = (text) => { feed.push({ t: Date.now(), text }); if (feed.length > 80) feed.shift(); };
  const ip = (req) => (o.trustProxy && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "?";

  // ---- persistence: rooms in the lobby or running, and finished results. Tokens are bearer secrets, so the files are 0600.
  const roomsFile = o.dataDir && path.join(o.dataDir, "rooms.json"), resultsFile = o.dataDir && path.join(o.dataDir, "results.json"), replayDir = o.dataDir && path.join(o.dataDir, "replays");
  let dirty = null;
  function write(file, data) { fs.mkdirSync(o.dataDir, { recursive: true }); const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 }); fs.renameSync(tmp, file); }
  function flush() { clearTimeout(dirty); dirty = null; if (!roomsFile) return; try {
    write(roomsFile, { version: GAME_VERSION, rooms: [...rooms.values()].map((r) => ({ code: r.code, watch: r.watch, public: r.public, label: r.label, campaign: r.campaign, chapter: r.chapter, seed: r.seed, build: r.build, status: r.status, created: r.created, active: r.active, seats: r.seats.map((s) => s && { name: s.name, hero: s.hero, token: s.token }) })) });
    write(resultsFile, { version: GAME_VERSION, results }); } catch (e) { o.log("persist failed: " + e.message); } }
  const save = () => { if (roomsFile && !dirty) dirty = setTimeout(flush, 400); };
  function load() { if (!roomsFile) return; try {
    if (fs.existsSync(resultsFile)) { const d = JSON.parse(fs.readFileSync(resultsFile, "utf8")); if (d.version === GAME_VERSION) results.push(...d.results); }
    if (fs.existsSync(roomsFile)) { const d = JSON.parse(fs.readFileSync(roomsFile, "utf8")); if (d.version === GAME_VERSION) d.rooms.forEach((x) => { // sockets are gone after a restart; the seats and tokens stay, so people can reconnect
      rooms.set(x.code, Object.assign(newRoom(x.code), x, { seats: x.seats.map((s) => s && Object.assign(s, { ws: null })), state: null })); }); o.log("restored " + rooms.size + " rooms and " + results.length + " results"); } } catch (e) { o.log("restore failed: " + e.message); } }

  function newRoom(code) { return { code, watch: "", public: true, label: "", campaign: "", chapter: 0, seed: 0, build: "", status: "lobby", created: Date.now(), active: Date.now(), seats: [null, null, null, null], state: null, stateAt: 0, viewers: new Set(), replay: [], replayBytes: 0, replayT0: 0 }; }
  const newCode = () => { let c; do { c = Array.from({ length: 4 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join(""); } while (rooms.has(c)); return c; };
  const roomByWatch = (w) => { for (const r of rooms.values()) if (r.watch === w) return r; return null; };
  const seatOf = (r, token) => { if (!r || typeof token !== "string" || !token) return -1; return r.seats.findIndex((s) => s && same(s.token, token)); };
  const humans = (r) => r.seats.filter(Boolean).length, online = (r) => r.seats.filter((s) => s && s.ws && !s.ws.closed).length;

  // ---- what a viewer sees: never tokens, never the invite code
  function roomView(r, admin) {
    return { watch: r.watch, code: admin ? r.code : mask(r.code), label: r.label, status: r.status, campaign: r.campaign, chapter: r.chapter, build: r.build, humans: humans(r), online: online(r), idleSec: Math.round((Date.now() - r.active) / 1000),
      seats: r.seats.map((s, i) => s && { seat: i, name: s.name, hero: s.hero, online: !!(s.ws && !s.ws.closed) }), summary: r.state ? summarize(r.state) : null, stateAgeSec: r.stateAt ? Math.round((Date.now() - r.stateAt) / 1000) : null, viewers: r.viewers.size };
  }
  function summarize(s) { return { tick: s.tick | 0, time: +s.time || 0, kills: s.kills | 0, hordes: s.hordes | 0, objective: String(s.objective || "").slice(0, 120), players: (s.players || []).map((p) => ({ name: String(p.name || "").slice(0, 16), hero: p.hero | 0, hp: Math.round(+p.hp || 0), alive: p.alive !== false })) }; }
  // The telemetry the host sends is clamped so one odd message cannot grow a room.
  function cleanState(s) {
    if (!s || typeof s !== "object") return null; const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
    return { tick: num(s.tick) | 0, time: num(s.time), kills: num(s.kills) | 0, hordes: num(s.hordes) | 0, objective: String(s.objective || "").slice(0, 120), campaign: String(s.campaign || "").slice(0, 32), chapter: num(s.chapter) | 0,
      world: { w: Math.min(2000, Math.max(1, num(s.world && s.world.w, 100))), h: Math.min(2000, Math.max(1, num(s.world && s.world.h, 100))) },
      players: (Array.isArray(s.players) ? s.players : []).slice(0, MAX_SEATS).map((p, i) => ({ seat: i, name: clean(p.name, "?"), hero: Math.max(0, Math.min(HEROES - 1, p.hero | 0)), hp: num(p.hp), maxHp: num(p.maxHp, 100), x: num(p.x), y: num(p.y), alive: p.alive !== false, gun: String(p.gun || "").slice(0, 24) })),
      zombies: (Array.isArray(s.zombies) ? s.zombies : []).slice(0, 300).map((z) => [num(z[0]), num(z[1])]) };
  }
  const sse = (res, d) => res.write("data: " + JSON.stringify(d) + "\n\n");
  const tell = (r, d) => r.viewers.forEach((res) => { try { sse(res, d); } catch (e) {} });

  // ---- the relay. Host frames start with one byte, the seat to deliver to (255 = every guest). Guest frames reach the host with their seat in front.
  function record(r, from, to, payload) {
    if (!replayDir || r.replayBytes + payload.length > o.maxReplayBytes) return; if (!r.replayT0) r.replayT0 = Date.now();
    const h = Buffer.alloc(10); h.writeUInt32BE(Date.now() - r.replayT0, 0); h[4] = from; h[5] = to; h.writeUInt32BE(payload.length, 6); r.replay.push(h, payload); r.replayBytes += payload.length + 10;
  }
  function saveReplay(r) {
    if (!replayDir || !r.replay.length) return; try { fs.mkdirSync(replayDir, { recursive: true });
      const head = Buffer.from(JSON.stringify({ format: "dead-end-replay/1", watch: r.watch, campaign: r.campaign, chapter: r.chapter, seed: r.seed, build: r.build, seats: r.seats.map((s) => s && { name: s.name, hero: s.hero }) }) + "\n");
      fs.writeFileSync(path.join(replayDir, r.watch + ".bin"), Buffer.concat([head, ...r.replay]), { mode: 0o600 }); r.replay = []; r.replayBytes = 0; } catch (e) { o.log("replay failed: " + e.message); }
  }
  function roster(r) { return { type: "roster", status: r.status, campaign: r.campaign, chapter: r.chapter, code: r.code, build: r.build, seats: r.seats.map((x) => x && { name: x.name, hero: x.hero, online: !!(x.ws && !x.ws.closed) }) }; }
  function tellSeats(r) { const m = JSON.stringify(roster(r)); r.seats.forEach((x) => { if (x && x.ws && !x.ws.closed) { try { x.ws.sendText(m); } catch (e) {} } }); }
  class SseConn { // the relay over plain HTTP for hosts whose proxy refuses WebSocket upgrades: server events down, POST /api/send up
    constructor(res, cb) { this.res = res; this.cb = cb; this.closed = false; this.lastSeen = Date.now(); this.socket = { destroy: () => { try { res.destroy(); } catch (e) {} } };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" }); res.write(": open\n\n");
      this.beat = setInterval(() => { try { res.write(": \n\n"); } catch (e) {} }, 15000); res.on("close", () => this.end()); }
    emit(o) { if (this.closed) return false; try { this.res.write("data: " + JSON.stringify(o) + "\n\n"); return true; } catch (e) { return false; } }
    sendText(t) { return this.emit({ t: "txt", d: t }); } sendBinary(b) { return this.emit({ t: "bin", d: Buffer.from(b).toString("base64") }); }
    send(op) { if (op === 8) this.end(); }
    end() { if (this.closed) return; this.closed = true; clearInterval(this.beat); try { this.res.end(); } catch (e) {} this.cb.onClose(); }
    fail() { this.end(); this.socket.destroy(); }
    get backlog() { return this.res.writableLength; }
    feed(buf) { this.lastSeen = Date.now(); let off = 0; while (off + 5 <= buf.length) { const kind = buf[off], len = buf.readUInt32BE(off + 1); off += 5; if (off + len > buf.length || len > o.maxFrame) break; this.cb.onMessage(buf.subarray(off, off + len), kind === 1); off += len; } }
  }
  class PollConn { // long-poll relay: for hosts whose proxy cannot keep a response open (it cuts event streams): short GET /api/poll waits, POST /api/send up
    constructor(sid, cb) { this.sid = sid; this.cb = cb; this.closed = false; this.lastSeen = Date.now(); this.q = []; this.n = 0; this.qbytes = 0; this.waiter = null;
      this.reap = setInterval(() => { if (Date.now() - this.lastSeen > 25000) this.end(); }, 4000); this.socket = { destroy: () => this.end() }; }
    emit(o) { if (this.closed) return false; this.q.push({ n: ++this.n, o }); this.qbytes += (o.d || "").length; this.release(); return true; }
    sendText(t) { return this.emit({ t: "txt", d: t }); } sendBinary(b) { return this.emit({ t: "bin", d: Buffer.from(b).toString("base64") }); }
    send(op) { if (op === 8) setImmediate(() => this.end()); }
    release() { const w = this.waiter; if (!w) return; this.waiter = null; clearTimeout(w.timer); this.reply(w.res, w.after); }
    reply(res, after) { this.q = this.q.filter((e) => e.n > after); this.qbytes = this.q.reduce((a, e) => a + (e.o.d || "").length, 0);
      const evs = this.q.slice(0, 300).map((e) => Object.assign({ n: e.n }, e.o)); try { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ evs, closed: this.closed })); } catch (e) {} }
    poll(res, after) { this.lastSeen = Date.now(); this.q = this.q.filter((e) => e.n > after); if (this.waiter) { this.release(); }
      if (this.q.length || this.closed) return this.reply(res, after); const w = { res, after, timer: setTimeout(() => { if (this.waiter === w) { this.waiter = null; this.lastSeen = Date.now(); this.reply(res, after); } }, 8000) };
      this.waiter = w; res.on("close", () => { if (this.waiter === w) { this.waiter = null; clearTimeout(w.timer); } }); }
    end() { if (this.closed) return; this.closed = true; clearInterval(this.reap); this.release(); this.cb.onClose(); }
    fail() { this.end(); }
    get backlog() { return this.qbytes; }
    feed(buf) { this.lastSeen = Date.now(); let off = 0; while (off + 5 <= buf.length) { const kind = buf[off], len = buf.readUInt32BE(off + 1); off += 5; if (off + len > buf.length || len > o.maxFrame) break; this.cb.onMessage(buf.subarray(off, off + len), kind === 1); off += len; } }
  }
  function attach(r, i, socket, mk) {
    const seat = r.seats[i]; if (seat.ws && !seat.ws.closed) { try { seat.ws.send(8, Buffer.alloc(0)); seat.ws.end(); } catch (e) {} } // the newest connection for a seat wins
    stat.sockets++; const host = i === 0;
    const conn = (mk || ((cb) => new WS.Conn(socket, Object.assign({ maxFrame: o.maxFrame }, cb))))({
      onMessage: (msg, isText) => {
        r.active = Date.now(); stat.frames++; stat.bytes += msg.length;
        if (isText) { // text frames are control: the host reports state, anybody can say hello
          let j; try { j = JSON.parse(msg.toString()); } catch (e) { return; }
          if (j.type === "ping") return;
          if (host && j.type === "state") { const s = cleanState(j.state); if (s) { r.state = s; r.stateAt = Date.now(); tell(r, { type: "state", state: s }); } }
          else if (host && j.type === "result") finish(r, j.result);
          return; }
        if (host) { if (msg.length < 1) return; const to = msg[0], body = msg.subarray(1); record(r, 0, to, body);
          r.seats.forEach((s, k) => { if (k !== 0 && s && s.ws && !s.ws.closed && (to === 255 || to === k) && s.ws.backlog < o.relayBacklog) s.ws.sendBinary(body); }); }
        else { const h = r.seats[0]; record(r, i, 0, msg); if (h && h.ws && !h.ws.closed && h.ws.backlog < o.relayBacklog) h.ws.sendBinary(Buffer.concat([Buffer.from([i]), msg])); }
      },
      onClose: () => {
        if (seat.ws !== conn) return; seat.ws = null; tell(r, { type: "room", room: roomView(r, false) }); ev(seat.name + " left " + mask(r.code));
        if (host && r.status === "lobby") { /* the lobby stays open: the host can come back with the same token */ }
        else if (host) { // the host leaving ends the run for everybody (design/multiplayer.md)
          r.seats.forEach((s, k) => { if (k && s && s.ws) { try { s.ws.sendText(JSON.stringify({ type: "host", event: "left" })); s.ws.end(); } catch (e) {} } }); if (r.status !== "finished") r.status = "ended"; saveReplay(r); }
        else { const h = r.seats[0]; if (h && h.ws && !h.ws.closed) h.ws.sendText(JSON.stringify({ type: "peer", seat: i, event: "leave" })); if (r.status === "lobby") r.seats[i] = null; } // before the start a leaver frees the seat
        tellSeats(r); save(); } });
    seat.ws = conn; r.active = Date.now(); ev(seat.name + " connected to " + mask(r.code));
    conn.sendText(JSON.stringify({ type: "hello", protocol: PROTOCOL, seat: i, room: roomView(r, false) }));
    if (!host) { const h = r.seats[0]; if (h && h.ws && !h.ws.closed) h.ws.sendText(JSON.stringify({ type: "peer", seat: i, event: "join", name: seat.name, hero: seat.hero })); }
    tell(r, { type: "room", room: roomView(r, false) }); tellSeats(r);
  }
  function finish(r, res) {
    if (!res || typeof res !== "object" || r.status === "finished") return; r.status = "finished"; r.active = Date.now();
    const out = { watch: r.watch, when: Date.now(), label: r.label, campaign: String(res.campaign || r.campaign).slice(0, 32), chapter: (res.chapter | 0) || r.chapter, seed: r.seed, won: !!res.won, time: +res.time || 0, kills: res.kills | 0,
      party: r.seats.filter(Boolean).map((s) => ({ name: s.name, hero: s.hero })), replay: !!replayDir };
    results.unshift(out); if (results.length > 200) results.pop(); saveReplay(r); tell(r, { type: "result", result: out }); ev((out.won ? "Chapter won" : "Run ended") + " in room " + mask(r.code) + ": " + out.kills + " kills"); save();
  }
  function closeRoom(r, why) { r.viewers.forEach((res) => { try { sse(res, { type: "closed", reason: why }); res.end(); } catch (e) {} }); r.seats.forEach((s) => { if (s && s.ws) { try { s.ws.sendText(JSON.stringify({ type: "closed", reason: why })); s.ws.end(); } catch (e) {} } });
    if (r.status === "running") saveReplay(r); rooms.delete(r.code); save(); ev("Room " + mask(r.code) + " closed (" + why + ")"); }

  // ---- http helpers
  function limited(req) { const k = ip(req), now = Date.now(); let b = hits.get(k); if (!b || now - b.t > o.rateWindowMs) b = { t: now, n: 0 }; b.n++; hits.set(k, b); const over = b.n > o.rateLimit; if (over) stat.limited++; return over; }
  function cors(req, res) { const org = req.headers.origin; if (!org) return; if (!origins) res.setHeader("access-control-allow-origin", "*"); else if (origins.includes(org)) { res.setHeader("access-control-allow-origin", org); res.setHeader("vary", "origin"); }
    res.setHeader("access-control-allow-headers", "content-type, authorization"); res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS"); }
  const body = (req) => new Promise((ok, no) => { let b = "", over = false; req.on("data", (d) => { if (over) return; b += d; if (b.length > 16384) { over = true; b = ""; no(new Error("Request too large.")); } }); req.on("end", () => { if (over) return; try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(new Error("Bad JSON.")); } }); });
  const json = (res, c, d) => { res.writeHead(c, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(d)); };
  const isAdmin = (req) => { if (!adminHash) return false; const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || "")); return !!m && crypto.timingSafeEqual(sha(m[1]), adminHash); };
  const secure = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
  const page = { "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src *; worker-src 'self' blob:; frame-ancestors 'none'", "x-frame-options": "DENY" };

  const assets = new Map(); // small pages are read once; the game build under /play/ is read per request so a new build needs no restart
  const addAsset = (url, file) => { try { assets.set(url, { buf: fs.readFileSync(file), type: MIME[path.extname(file)] || "application/octet-stream" }); } catch (e) {} };
  addAsset("/", path.join(PUB, "index.html")); addAsset("/watch", path.join(PUB, "watch.html")); addAsset("/favicon.ico", path.join(PUB, "favicon.ico")); addAsset("/favicon.svg", path.join(PUB, "favicon.svg"));

  function status(admin) {
    const list = [...rooms.values()].sort((a, b) => b.active - a.active); let hum = 0, onl = 0;
    rooms.forEach((r) => { hum += humans(r); onl += online(r); });
    return { admin, server: { name: "dead-end-server", game: GAME_VERSION, protocol: PROTOCOL, node: process.version, uptimeSec: Math.round((Date.now() - started) / 1000), rssMB: Math.round(process.memoryUsage().rss / 1048576), maxRooms: o.maxRooms, persist: roomsFile ? "enabled" : "off", play: fs.existsSync(path.join(PUB, "play", "index.html")) },
      totals: { rooms: rooms.size, running: list.filter((r) => r.status === "running").length, humans: hum, online: onl, created: stat.created, joins: stat.joins, frames: stat.frames, bytes: stat.bytes, rateLimited: stat.limited, finished: results.length },
      rooms: list.slice(0, 100).map((r) => roomView(r, admin)), results: results.slice(0, 30), events: feed.slice().reverse() };
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x"); cors(req, res); const p = u.pathname;
    try {
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
      if (p === "/health") return json(res, 200, { ok: true });
      if (p === "/api/info") return json(res, 200, { name: "dead-end-server", game: GAME_VERSION, protocol: PROTOCOL, rooms: rooms.size, maxSeats: MAX_SEATS, play: fs.existsSync(path.join(PUB, "play", "index.html")), relay: "/ws", relayHttp: "/api/stream", relayPoll: "/api/poll" });
      if (p === "/api/status") { if (limited(req)) return json(res, 429, { error: "Slow down." }); return json(res, 200, status(isAdmin(req))); }
      if (p === "/api/results") return json(res, 200, { results: results.slice(0, 100) });
      if (p === "/api/poll" && req.method === "GET") {
        const r = rooms.get(String(u.searchParams.get("room") || "").toUpperCase()), i = seatOf(r, u.searchParams.get("token"));
        if (i < 0) return json(res, 403, { error: "Not in this room." });
        if (r.status === "finished" || r.status === "ended") return json(res, 410, { error: "That run is over." });
        const sid = String(u.searchParams.get("sid") || "x").slice(0, 40), after = parseInt(u.searchParams.get("after") || "0", 10) || 0;
        let pc = r.seats[i].ws; if (!(pc && !pc.closed && pc instanceof PollConn && pc.sid === sid)) { attach(r, i, null, (cb) => new PollConn(sid, cb)); pc = r.seats[i].ws; }
        return pc.poll(res, after); }
      if ((p === "/api/stream" && req.method === "GET") || (p === "/api/send" && req.method === "POST")) { // the HTTP relay (no WebSocket needed)
        const r = rooms.get(String(u.searchParams.get("room") || "").toUpperCase()), i = seatOf(r, u.searchParams.get("token"));
        if (i < 0) return json(res, 403, { error: "Not in this room." });
        if (r.status === "finished" || r.status === "ended") return json(res, 410, { error: "That run is over." });
        if (p === "/api/stream") return attach(r, i, null, (cb) => new SseConn(res, cb));
        const sc = r.seats[i].ws; if (!sc || sc.closed || !sc.feed) return json(res, 409, { error: "Open the stream first." });
        const chunks = []; let n = 0; for await (const c of req) { n += c.length; if (n > o.maxFrame + 4096) { return json(res, 413, { error: "Too large." }); } chunks.push(c); }
        sc.feed(Buffer.concat(chunks)); res.writeHead(204); return res.end(); }
      const w = /^\/api\/watch\/([A-Za-z0-9]{6,12})$/.exec(p);
      if (w && req.method === "GET") { const r = roomByWatch(w[1]); if (!r) return json(res, 404, { error: "No such room." });
        const k = ip(req); if ((watching.get(k) || 0) >= o.maxWatchersPerIp) return json(res, 429, { error: "Too many open viewers." }); watching.set(k, (watching.get(k) || 0) + 1);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" }); r.viewers.add(res);
        sse(res, { type: "room", room: roomView(r, false) }); if (r.state) sse(res, { type: "state", state: r.state });
        const ka = setInterval(() => res.write(": ka\n\n"), 20000);
        req.on("close", () => { clearInterval(ka); watching.set(k, Math.max(0, (watching.get(k) || 1) - 1)); r.viewers.delete(res); }); return; }
      const rp = /^\/api\/replay\/([A-Za-z0-9]{6,12})$/.exec(p);
      if (rp && req.method === "GET") { if (!replayDir) return json(res, 404, { error: "Replays are not being kept." }); const f = path.join(replayDir, rp[1] + ".bin");
        return fs.readFile(f, (e, d) => { if (e) return json(res, 404, { error: "No replay for that room." }); res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=" + rp[1] + ".deadend-replay" }); res.end(d); }); }
      if (p.startsWith("/api/") && req.method === "POST") {
        if (limited(req)) return json(res, 429, { error: "Slow down." });
        const b = await body(req);
        if (p === "/api/admin/close") { if (!isAdmin(req)) return json(res, 403, { error: "Admin key required." });
          if (b.all === "finished") { let n = 0; [...rooms.values()].forEach((x) => { if (x.status === "finished" || x.status === "ended") { closeRoom(x, "closed by admin"); n++; } }); return json(res, 200, { ok: true, closed: n }); }
          const x = rooms.get(String(b.room || "").toUpperCase()) || roomByWatch(String(b.room || "")); if (!x) return json(res, 404, { error: "No such room." }); closeRoom(x, "closed by admin"); return json(res, 200, { ok: true, closed: 1 }); }
        if (p === "/api/create") { if (rooms.size >= o.maxRooms) return json(res, 503, { error: "The server is full. Try again later." });
          stat.created++; const c = newCode(), token = crypto.randomUUID(), r = newRoom(c);
          r.watch = crypto.randomBytes(5).toString("hex").slice(0, 8); r.public = b.public !== false; r.label = clean(b.label, ""); r.campaign = clean(b.campaign, ""); r.chapter = Math.max(0, Math.min(9, b.chapter | 0));
          r.seed = Number.isSafeInteger(b.seed) ? b.seed : 0; r.build = clean(b.build, "");
          r.seats[0] = { name: clean(b.name, "Host"), hero: Math.max(0, Math.min(HEROES - 1, b.hero | 0)), token, ws: null }; rooms.set(c, r); save(); ev("Room " + mask(c) + " opened by " + r.seats[0].name);
          return json(res, 200, { room: c, watch: r.watch, token, seat: 0, ws: "/ws?room=" + c + "&token=" + token }); }
        if (p === "/api/rejoin") { const r = rooms.get(String(b.room || "").toUpperCase()), i = seatOf(r, b.token); if (i < 0) return json(res, 403, { error: "Not in this room." }); return json(res, 200, { room: r.code, watch: r.watch, seat: i, ws: "/ws?room=" + r.code + "&token=" + b.token }); }
        const r = rooms.get(String(b.room || "").toUpperCase()); if (!r) return json(res, 404, { error: "No such room." });
        if (p === "/api/join") {
          if (r.status === "finished" || r.status === "ended") return json(res, 400, { error: "That run is over." });
          if (b.build && r.build && String(b.build) !== r.build) return json(res, 409, { error: "Different game build: you have " + clean(b.build, "?") + ", the host has " + r.build + ". Everyone must run the same build." });
          const nm = clean(b.name, "").toLowerCase(), j = nm ? r.seats.findIndex((s) => s && s.name.toLowerCase() === nm) : -1;
          if (j >= 0) { if (r.seats[j].ws && !r.seats[j].ws.closed) return json(res, 409, { error: "That player is connected right now. Use another name." }); r.seats[j].token = crypto.randomUUID(); save(); // a dropped player takes their own seat back by name
            return json(res, 200, { room: r.code, watch: r.watch, token: r.seats[j].token, seat: j, rejoined: true, ws: "/ws?room=" + r.code + "&token=" + r.seats[j].token }); }
          const free = r.seats.findIndex((s) => !s); if (free < 0) return json(res, 400, { error: "The room is full (four seats). No bots fill a seat." });
          stat.joins++; const token = crypto.randomUUID(); r.seats[free] = { name: clean(b.name, "Player" + (free + 1)), hero: Math.max(0, Math.min(HEROES - 1, b.hero | 0)), token, ws: null }; r.active = Date.now(); save();
          ev(r.seats[free].name + " joined " + mask(r.code)); tell(r, { type: "room", room: roomView(r, false) });
          return json(res, 200, { room: r.code, watch: r.watch, token, seat: free, ws: "/ws?room=" + r.code + "&token=" + token }); }
        const i = seatOf(r, b.token); if (i < 0) return json(res, 403, { error: "Not in this room." });
        if (p === "/api/start") { if (i !== 0) return json(res, 403, { error: "Only the host can start." }); if (b.campaign) r.campaign = clean(b.campaign, "").slice(0, 32); if (b.chapter) r.chapter = Math.max(0, Math.min(99, b.chapter | 0)); r.status = "running"; r.active = Date.now(); save(); tell(r, { type: "room", room: roomView(r, false) }); tellSeats(r); ev("Room " + mask(r.code) + " started"); return json(res, 200, { ok: true }); }
        if (p === "/api/state") { if (i !== 0) return json(res, 403, { error: "Only the host reports state." }); const s = cleanState(b.state); if (!s) return json(res, 400, { error: "Bad state." }); r.state = s; r.stateAt = Date.now(); r.active = Date.now(); tell(r, { type: "state", state: s }); return json(res, 200, { ok: true }); }
        if (p === "/api/result") { if (i !== 0) return json(res, 403, { error: "Only the host reports the result." }); finish(r, b.result); return json(res, 200, { ok: true }); }
        if (p === "/api/leave") { if (i === 0) { closeRoom(r, "closed by the host"); return json(res, 200, { ok: true, closed: true }); }
          const nm = r.seats[i].name; if (r.seats[i].ws) { try { r.seats[i].ws.end(); } catch (e) {} } r.seats[i] = null; save(); tell(r, { type: "room", room: roomView(r, false) }); ev(nm + " left " + mask(r.code)); return json(res, 200, { ok: true }); }
        return json(res, 404, { error: "Unknown call." });
      }
      if (req.method === "GET" || req.method === "HEAD") {
        if (p.startsWith("/watch/")) { const a = assets.get("/watch"); if (a) { res.writeHead(200, Object.assign({ "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }, secure, page)); return res.end(a.buf); } }
        const a = assets.get(p === "/status" ? "/" : p);
        if (a) { const html = a.type === "text/html"; res.writeHead(200, Object.assign({ "content-type": a.type + (/^(text|application\/json)/.test(a.type) ? "; charset=utf-8" : ""), "cache-control": html ? "no-cache" : "public, max-age=300" }, secure, html ? page : {})); return res.end(req.method === "HEAD" ? undefined : a.buf); }
        if (p === "/play") { res.writeHead(302, { location: "/play/" }); return res.end(); }
        if (p.startsWith("/play/")) { // the browser build of the game
          const root = path.join(PUB, "play"); let f = path.normalize(path.join(root, p.slice(6) || "index.html")); if (p.endsWith("/")) f = path.join(f, "index.html");
          if (!f.startsWith(root + path.sep) && f !== root) { res.writeHead(404); return res.end("not found"); }
          return fs.readFile(f, (e, d) => { if (e) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("The browser build is not installed on this server yet. See README: scripts/sync-game.sh."); }
            const type = MIME[path.extname(f)] || "application/octet-stream"; res.writeHead(200, Object.assign({ "content-type": type + (/^text/.test(type) ? "; charset=utf-8" : ""), "cache-control": path.extname(f) === ".html" ? "no-cache" : "public, max-age=300" }, secure, path.extname(f) === ".html" ? page : {})); res.end(req.method === "HEAD" ? undefined : d); }); }
      }
      json(res, 404, { error: "Not found." });
    } catch (e) { const big = e.message === "Request too large."; if (big) res.on("finish", () => req.destroy()); json(res, big ? 413 : 400, { error: String(e.message || e) }); }
  });

  server.on("upgrade", (req, socket) => { // the relay: /ws?room=CODE&token=TOKEN
    const u = new URL(req.url, "http://x");
    if (u.pathname !== "/ws") return socket.destroy();
    const org = req.headers.origin; if (org && origins && !origins.includes(org)) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); return socket.destroy(); }
    const r = rooms.get(String(u.searchParams.get("room") || "").toUpperCase()), i = seatOf(r, u.searchParams.get("token"));
    if (i < 0) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); return socket.destroy(); }
    if (r.status === "finished" || r.status === "ended") { socket.write("HTTP/1.1 410 Gone\r\n\r\n"); return socket.destroy(); }
    if (WS.accept(req, socket)) attach(r, i, socket);
  });

  // housekeeping: drop idle rooms, forget old rate-limit buckets, close sockets that have been silent too long
  const sweep = setInterval(() => { const now = Date.now();
    rooms.forEach((r, k) => { r.seats.forEach((s) => { if (s && s.ws && now - s.ws.lastSeen > o.silentMs) s.ws.fail(); });
      const done = r.status === "finished" || r.status === "ended"; if (now - r.active > (done ? o.finishedTtlMs : o.roomTtlMs) && online(r) === 0 && !r.viewers.size) { rooms.delete(k); save(); } });
    hits.forEach((b, k) => { if (now - b.t > o.rateWindowMs) hits.delete(k); }); }, 15000); sweep.unref();
  load();
  function close() { clearInterval(sweep); flush(); rooms.forEach((r) => { r.viewers.forEach((x) => { try { x.end(); } catch (e) {} }); r.seats.forEach((s) => { if (s && s.ws) { try { s.ws.end(); s.ws.socket.destroy(); } catch (e) {} } }); }); return new Promise((ok) => server.close(ok)); }
  return { server, rooms, results, close, flush };
}
module.exports = { createApp, PROTOCOL, GAME_VERSION };
