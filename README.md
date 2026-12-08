# DEAD END server

The deployable server for [DEAD END](https://github.com/SolutionsAsService/dead-end): a top-down zombie survival and horror game with up to four-person co-op, no bots. Same shape as [concrete-crown-server](https://github.com/SolutionsAsService/concrete-crown-server): no dependencies, Node 20 or later, one process, a status page at its address.

It does four jobs, and none of them runs the game rules (the game runs on the players' machines, deterministically; see the game's `design/multiplayer.md`):

1. **Rooms** with four-letter invite codes, so friends never forward a port: the host and the guests all dial out to this server. Up to four humans, no bots, a dropped player takes their own seat back by name.
2. **A relay** for the lockstep traffic (a WebSocket, so a browser can use it too, which it could not with the game's raw TCP). The server forwards bytes and never looks inside.
3. **A viewer.** The host's game reports a small state summary once a second; the status page lists every room, and `/watch/<id>` draws a live map of where everyone is, health, objective, kills. Finished runs are kept, with a replay file of the frames.
4. **The browser build** of the game at `/play/`.

**What exists and what does not.** Built and tested here (8 tests, `npm test`): rooms, the four-seat rule, the relay in both directions including a snapshot-sized frame, rejoin by name, viewer streams and clamping, results, replay recording, restart persistence, path safety, rate limits, admin. **Not built yet, in the game repository:** the game connecting to this relay (today its co-op is direct TCP, `--host` and `--join`), reporting state and results to this server, and replay playback. Until then the page lists rooms made through the API (see `docs/PROTOCOL.md`) and `/play/` can serve the browser build (it is deployed on its own as `dead-end-web`, so `/play/` is empty unless you run `scripts/sync-game.sh`). Progress is saved in the visitor's browser (IndexedDB), not on this server; the web build has no co-op yet because it cannot open raw sockets.

## Run it

```bash
npm start
```

Listens on `PORT` (default 8080). `GET /health`, `GET /api/info`. Open the address in a browser for the status page.

```bash
npm test
```

Container (any host that runs images; Node 22 alpine, non-root, healthcheck, state in `/data`):

```bash
docker build -t dead-end-server .
```

```bash
docker run -p 8080:8080 -v dedata:/data dead-end-server
```

## Deploying (for example to Shadw)

- Run **exactly one instance**: rooms and sockets live in the process. Mount a persistent volume at `/data`.
- Put it behind **HTTPS** (a page on https cannot open a plain `ws://`); the WebSocket upgrade must pass through the proxy. Set `TRUST_PROXY=1` behind one so rate limits see real addresses.
- Set `ALLOWED_ORIGINS` to the game's site (comma list) or leave `*`: tokens are bearer secrets in request bodies, there are no cookies.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | listen address |
| `DATA_DIR` | `./data` (`/data` in the image); empty = no saving | `rooms.json`, `results.json` (mode 0600) and `replays/` |
| `ALLOWED_ORIGINS` | `*` | CORS and WebSocket origin allowlist |
| `MAX_ROOMS` | `100` | rooms at once |
| `TRUST_PROXY` | off | `1` to trust `X-Forwarded-For` |
| `ADMIN_TOKEN` | none | shows full invite codes on `/api/status` and the page's admin box; allows `POST /api/admin/close` (`{"room": "CODE"}` or `{"all": "finished"}`) |

## Putting the browser build in

In the game repository build the web files (`scripts/build_web.sh` once it exists), then here:

```bash
npm run sync
```

That copies the game's `build/web/` into `public/play/` and records its hash in `vendor/PLAY.sha256`. The server reads those files per request, so no restart is needed.

## Files

`src/app.js` (everything), `src/ws.js` (the WebSocket), `public/index.html` (status page), `public/watch.html` (live viewer), `docs/PROTOCOL.md`, `tests/server.test.js`, `scripts/sync-game.sh`.
