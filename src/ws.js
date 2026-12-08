// A small WebSocket (RFC 6455) for the relay: server-side upgrade, frame reader and writer. No dependencies.
// Text and binary messages, ping/pong, close, fragmented messages, masked client frames. No extensions, no compression.
"use strict";
const crypto = require("crypto");
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function accept(req, socket) {
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket") { socket.destroy(); return false; }
  const sum = crypto.createHash("sha1").update(key + GUID).digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + sum + "\r\n\r\n");
  return true;
}

function frame(opcode, payload, mask) {
  const len = payload.length, head = [0x80 | opcode];
  const m = mask ? 0x80 : 0;
  if (len < 126) head.push(m | len);
  else if (len < 65536) head.push(m | 126, len >> 8, len & 255);
  else { head.push(m | 127, 0, 0, 0, 0, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255); }
  if (!mask) return Buffer.concat([Buffer.from(head), payload]);
  const key = crypto.randomBytes(4), out = Buffer.from(payload);
  for (let i = 0; i < out.length; i++) out[i] ^= key[i & 3];
  return Buffer.concat([Buffer.from(head), key, out]);
}

// Wraps a raw socket. Emits through the callbacks: onMessage(buf, isText), onClose().
class Conn {
  constructor(socket, { maxFrame = 8 << 20, maskOut = false, onMessage, onClose } = {}) {
    this.socket = socket; this.buf = Buffer.alloc(0); this.parts = []; this.partsLen = 0; this.partsOp = 0; this.maxFrame = maxFrame;
    this.maskOut = maskOut; this.onMessage = onMessage || (() => {}); this.onClose = onClose || (() => {}); this.closed = false; this.lastSeen = Date.now();
    socket.on("data", (d) => this.feed(d));
    socket.on("close", () => this.end()); socket.on("error", () => this.end()); socket.on("end", () => this.end());   // a half-closed socket is a gone peer
    socket.setNoDelay(true);
  }
  feed(d) {
    this.lastSeen = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 15, masked = (b[1] & 0x80) !== 0; let len = b[1] & 127, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; if (b.readUInt32BE(2) !== 0) return this.fail(); len = b.readUInt32BE(6); off = 10; }
      if (len > this.maxFrame) return this.fail();
      const need = off + (masked ? 4 : 0) + len; if (b.length < need) return;
      let payload = Buffer.from(b.subarray(off + (masked ? 4 : 0), need));
      if (masked) { const k = b.subarray(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= k[i & 3]; }
      this.buf = b.subarray(need);
      if (op >= 8) { // control frames are never fragmented
        if (op === 8) { this.send(8, Buffer.alloc(0)); return this.end(); }
        if (op === 9) this.send(10, payload);
        continue;
      }
      if (op !== 0) { this.parts = []; this.partsLen = 0; this.partsOp = op; }
      else if (!this.partsOp) return this.fail();
      this.parts.push(payload); this.partsLen += payload.length;
      if (this.partsLen > this.maxFrame) return this.fail();
      if (fin) { const msg = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts), text = this.partsOp === 1; this.parts = []; this.partsLen = 0; this.partsOp = 0; this.onMessage(msg, text); }
    }
  }
  send(op, payload) { if (this.closed || this.socket.destroyed) return false; this.socket.write(frame(op, payload, this.maskOut)); return true; }
  sendText(s) { return this.send(1, Buffer.from(s)); }
  sendBinary(b) { return this.send(2, b); }
  fail() { this.end(); this.socket.destroy(); }
  end() { if (this.closed) return; this.closed = true; try { this.socket.end(); } catch (e) {} this.onClose(); }
  get backlog() { return this.socket.writableLength; }
}
module.exports = { accept, frame, Conn };
