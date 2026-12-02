// The spike scripts' Phoenix client, against a minimal local WebSocket server that answers like
// a Phoenix channel: join reply, a pushed event, heartbeats.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { describe, it } from "node:test";
import { PhoenixSocket, redact } from "../scripts/spike/lib.ts";

function sendText(socket: Socket, text: string): void {
  const data = Buffer.from(text);
  const header = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 0xff]);
  socket.write(Buffer.concat([header, data]));
}

/** Reads masked client frames. Calls onText per text frame. Enough for small test messages. */
function readFrames(socket: Socket, onText: (text: string) => void): void {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0]! & 0x0f;
      let length = buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        length = buffer.readUInt16BE(2);
        offset = 4;
      }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length).map((b, i) => b ^ mask[i % 4]!));
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      if (opcode === 1) onText(payload.toString());
    }
  });
}

function fakePhoenix(): Promise<{ url: string; requests: string[]; frames: unknown[][]; close: () => void }> {
  const requests: string[] = [];
  const frames: unknown[][] = [];
  const server = createServer();
  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    requests.push(req.url ?? "");
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    readFrames(socket, (text) => {
      const frame = JSON.parse(text) as [string | null, string, string, string, unknown];
      frames.push(frame);
      const [joinRef, ref, topic, event] = frame;
      if (event === "phx_join" && topic === "room:bad") {
        sendText(socket, JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "error", response: { reason: "invalid_room_id" } }]));
      } else if (event === "phx_join") {
        sendText(socket, JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]));
        sendText(socket, JSON.stringify([joinRef, null, topic, "interaction_entries", { entries: [{ id: "e1", type: "chat_message" }] }]));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `ws://127.0.0.1:${port}/api/v2/connections/web-chats`, requests, frames, close: () => server.close() });
    });
  });
}

describe("PhoenixSocket", () => {
  it("connects at <url>/websocket with the ticket and vsn 2.0.0, joins, and receives pushes", async () => {
    const server = await fakePhoenix();
    try {
      const socket = await PhoenixSocket.open("test", server.url, { ticket: "t-123" });
      const events: string[] = [];
      socket.on((m) => events.push(`${m.topic} ${m.event} ${JSON.stringify(m.payload)}`));
      const joined = await socket.join("room:abc", {});
      assert.equal(joined.status, "ok");
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(events, ['room:abc interaction_entries {"entries":[{"id":"e1","type":"chat_message"}]}']);
      const bad = await socket.join("room:bad", {});
      assert.equal(bad.status, "error");
      assert.equal(bad.response.reason, "invalid_room_id");
      socket.close();
      await socket.closed;
      assert.equal(server.requests[0], "/api/v2/connections/web-chats/websocket?ticket=t-123&vsn=2.0.0");
      assert.deepEqual(server.frames[0], ["1", "1", "room:abc", "phx_join", {}]);
    } finally {
      server.close();
    }
  });
});

describe("redact", () => {
  it("hides secret-looking fields and JWT-looking strings, and keeps the rest", () => {
    const out = redact({ access_token: "abc", ticket: "SFMyNTY", id: "v1", nested: { value: "eyJa.eyJb.c" } }) as any;
    assert.equal(out.id, "v1");
    assert.match(out.access_token, /^\[redacted/);
    assert.match(out.ticket, /^\[redacted/);
    assert.match(out.nested.value, /^\[redacted/);
  });
});
