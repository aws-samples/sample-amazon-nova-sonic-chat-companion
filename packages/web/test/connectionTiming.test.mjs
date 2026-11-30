import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { trackConnectionTiming } from "../src/lib/connectionTiming.ts";

function fakeSocket() {
  const socket = new EventEmitter();
  const manager = new EventEmitter();
  manager.engine = { transport: new EventEmitter() };
  socket.io = manager;
  return socket;
}

test("measures a new connection, then a reconnect, from their own starts", async () => {
  let clock = 1000;
  const socket = fakeSocket();
  const seen = [];
  trackConnectionTiming(socket, (t) => seen.push(t), () => clock);

  clock = 1800; socket.io.engine.transport.emit("open");   // HTTP 101
  clock = 1910; socket.io.emit("open");                    // Engine.IO open packet
  clock = 2050; socket.emit("connect");                    // Socket.IO connected
  assert.deepEqual(seen[0], { connection: "new", webSocketOpenMs: 800, handshakeMs: 910, connectMs: 1050 });

  clock = 5000; socket.emit("disconnect");
  socket.io.engine = { transport: new EventEmitter() };    // the manager opens a new engine
  await Promise.resolve();                                 // let the transport watcher attach
  clock = 5300; socket.io.engine.transport.emit("open");
  clock = 5350; socket.io.emit("open");
  clock = 5400; socket.emit("connect");
  assert.deepEqual(seen[1], { connection: "reconnect", webSocketOpenMs: 300, handshakeMs: 350, connectMs: 400 });
});
