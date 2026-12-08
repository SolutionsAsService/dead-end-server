#!/usr/bin/env node
// Start the server. Configuration is by environment variable (all optional):
//   PORT=8080  HOST=0.0.0.0  DATA_DIR=./data  ALLOWED_ORIGINS=*  (or a comma list)  TRUST_PROXY=1  MAX_ROOMS=100  ADMIN_TOKEN=secret
"use strict";
const { createApp, GAME_VERSION } = require("./app.js");
const e = process.env, log = (m) => console.log(JSON.stringify({ t: new Date().toISOString(), m }));
const app = createApp({ dataDir: e.DATA_DIR === "" ? null : e.DATA_DIR || "./data", allowedOrigins: e.ALLOWED_ORIGINS || "*", adminToken: e.ADMIN_TOKEN || "", trustProxy: e.TRUST_PROXY === "1", maxRooms: +e.MAX_ROOMS || 100, log });
const port = +e.PORT || 8080, host = e.HOST || "0.0.0.0";
app.server.listen(port, host, () => log("dead-end-server " + GAME_VERSION + " listening on " + host + ":" + port));
let closing = false; for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { if (closing) return; closing = true; log(sig + ": saving and shutting down"); app.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
