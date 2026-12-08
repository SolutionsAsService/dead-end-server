# Protocol

Everything is HTTP plus one WebSocket. Version: `protocol: 1` (`GET /api/info`). The design it serves is `design/multiplayer.md` in the game repository: lockstep co-op, one host, up to four humans, **no bots**, drop in and out.

The server never reads or runs game frames. It is a post office: rooms, a relay, a viewer feed. So it cannot disagree with the game about rules, and a game update needs no server update (only `build` strings must match between players).

## Rooms (JSON over HTTP POST)

| Call | Body | Answer |
| --- | --- | --- |
| `/api/create` | `name, hero (0-8), campaign, chapter, seed, build, label, public` | `{room, watch, token, seat:0, ws}` |
| `/api/join` | `room, name, hero, build` | `{room, watch, token, seat, ws}`; 400 when four seats are taken; 409 when `build` differs from the host's; a dropped player rejoins by **name** and gets a new token (`rejoined:true`) |
| `/api/rejoin` | `room, token` | `{seat, ws}` |
| `/api/start` | `room, token` (host) | marks the room `running` |
| `/api/state` | `room, token, state` (host) | telemetry for viewers, see below (the same can be sent as a WebSocket text frame) |
| `/api/result` | `room, token, result` (host) | `{won, time, kills, campaign, chapter}` stored in the results list; saves the replay |
| `/api/leave` | `room, token` | a guest frees their seat; the host closing ends the room |

`room` is a four-letter invite code and is a secret: the status page masks it (`A••D`). `token` is a bearer secret per seat. `watch` is a public eight-character id for viewing.

Read-only: `GET /health`, `GET /api/info`, `GET /api/status` (masked, or full with `Authorization: Bearer <ADMIN_TOKEN>`), `GET /api/results`, `GET /api/watch/<watch>` (SSE), `GET /api/replay/<watch>` (a saved run).

## The relay: `GET /ws?room=CODE&token=TOKEN` (WebSocket upgrade)

Star topology, exactly the shape of `design/multiplayer.md`: guests talk to the host, the host talks to guests.

- **Guest to host.** A binary frame is delivered to the host with one byte in front: the sender's seat (1-3).
- **Host to guests.** A binary frame starts with one byte, the target: a seat `1-3`, or `255` for every guest. The server strips that byte.
- **Text frames are control** (JSON). Server to client: `{"type":"hello","protocol":1,"seat":n,"room":{...}}` on connect; to the host `{"type":"peer","seat":n,"event":"join"|"leave","name","hero"}` (the host sends a SNAPSHOT to a joiner and puts JOIN in a TICK); to guests `{"type":"host","event":"left"}` when the host leaves (the run ends, as designed); `{"type":"closed","reason"}`. Client to server (host only): `{"type":"state","state":{...}}` and `{"type":"result","result":{...}}`.
- **Lobby.** Before `/api/start` the room status is `lobby`: it stays open (the host may drop and come back with the same token; a guest who leaves frees the seat). Every connected seat gets `{"type":"roster","status","code","seats":[{name,hero,online}|null]}` on connect and on every change, including the start (`status:"running"`). Any client may send `{"type":"ping"}` text frames to stay alive (the page sends one every 15 s).
- One socket per seat: a newer connection replaces an older one. A seat silent for 45 s is dropped. Frames up to 8 MiB (a SNAPSHOT). A peer whose send buffer passes 16 MiB loses frames rather than slowing everyone.
- Bad token or code: HTTP 403 on the upgrade. A finished room: 410.

What goes inside the frames is the game's business (HELLO, INPUT, TICK, HASH, SNAPSHOT from `src/core/net.nim`); the server does not look.

## The relay over plain HTTP (when the host refuses WebSocket upgrades)

`GET /api/stream?room=CODE&token=TOKEN` is an event stream: every relayed frame arrives as `data: {"t":"bin","d":"<base64>"}` or `{"t":"txt","d":"<json text>"}` (the same frames the WebSocket would carry, host and guests alike).
`POST /api/send?room=CODE&token=TOKEN` takes one or more records, each `u8 kind (1 text, 2 binary)`, `u32 big-endian length`, bytes, and handles them exactly like WebSocket frames from that seat (a host's binary frame starts with the target seat byte). Open the stream first (409 otherwise). The game page tries the WebSocket and falls back to this after 6 s or an error; `?transport=sse` forces it.

### Long-poll relay (when a proxy cuts open responses)

Some hosts (Shadw) reset a response that stays open (`ERR_HTTP2_PROTOCOL_ERROR`), which kills the event stream. `GET /api/poll?room=CODE&token=TOKEN&sid=SESSION&after=N` returns `{evs:[{n,t,d}], closed}`: events after sequence `N` (acknowledging everything up to it), answered at once if any are queued, otherwise after at most 8 s with an empty list. `t` is `txt` (d = the JSON text) or `bin` (d = base64). The first poll of a new `sid` takes the seat over; a seat that is not polled for 25 s counts as gone. Frames go up with `POST /api/send` as above. The game page falls back to this after the WebSocket fails; `?transport=poll` forces it, `?transport=sse` forces the event stream.

## Viewer state (host to server)

```json
{ "tick": 3600, "time": 60.0, "kills": 12, "hordes": 1, "objective": "Find the fuse box", "campaign": "motel", "chapter": 1,
  "world": { "w": 120, "h": 76 },
  "players": [ { "name": "Host", "hero": 1, "hp": 80, "maxHp": 125, "x": 10.5, "y": 20.0, "alive": true, "gun": "Pistol" } ],
  "zombies": [ [12.0, 30.5] ] }
```

Everything is clamped on arrival (4 players, 300 zombies, text lengths). Viewers cannot send anything. Send about once a second.

## Replays

Every relayed frame is recorded while the room runs (up to 32 MiB), and written on finish or when the host leaves to `DATA_DIR/replays/<watch>.bin`:
a JSON header line (`dead-end-replay/1`, campaign, chapter, seed, build, party), then records of `u32 ms since first frame, u8 from seat, u8 to (255 = all), u32 length, payload`.
Because the sim is deterministic, the game can play a replay back from the frames. That playback is **not built yet**; the file is the half that the server owns.

## Limits

Rate limit per address on API calls, 12 open viewers per address, 100 rooms, rooms idle 6 hours are dropped (finished ones after 24 hours). State, tokens and results are saved to `DATA_DIR` (mode 0600) so a restart keeps seats; sockets do not survive a restart, players reconnect.
