import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as ioClient } from "socket.io-client";
import WebSocket from "ws";
import {
  AGENTCORE_SUBPROTOCOL,
  AgentCoreWebSocketServer,
  MAX_FRAME_BYTES,
  fitToFrameLimit,
  installUpgradeUrlShim,
  rewriteUpgradeUrl,
  selectSubprotocol,
} from "../src/agentcore";
import { loadAppSecrets } from "../src/bootstrap";
import { groupsFromClaims } from "../src/lambda/mcpApi";
import {
  RestoreDetector,
  SessionMetrics,
  markUpgrade,
  sanitizeClientMetrics,
  toMetricData,
  upgradeTimings,
} from "../src/sessionMetrics";

test("rewriteUpgradeUrl restores the Engine.IO query AgentCore strips", () => {
  assert.equal(rewriteUpgradeUrl("/ws"), "/ws/?EIO=4&transport=websocket");
  assert.equal(rewriteUpgradeUrl("/ws/"), "/ws/?EIO=4&transport=websocket");
  assert.equal(
    rewriteUpgradeUrl("/ws/?EIO=4&transport=websocket&sid=abc"),
    "/ws/?EIO=4&transport=websocket&sid=abc"
  );
  assert.equal(rewriteUpgradeUrl("/other?x=1"), "/other?x=1");
});

test("selectSubprotocol answers only the AgentCore sentinel", () => {
  assert.equal(
    selectSubprotocol(new Set([`${AGENTCORE_SUBPROTOCOL}.dG9rZW4`, AGENTCORE_SUBPROTOCOL])),
    AGENTCORE_SUBPROTOCOL
  );
  assert.equal(selectSubprotocol(new Set(["chat"])), false);
});

test("fitToFrameLimit leaves small payloads alone", () => {
  const data = { content: "abc", role: "ASSISTANT" };
  assert.deepEqual(fitToFrameLimit("textOutput", data), [data]);
});

test("fitToFrameLimit splits audioOutput on whole samples and preserves the audio", () => {
  const pcm = Buffer.alloc(150_000);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i % 251;
  const data = { content: pcm.toString("base64"), contentId: "c1" };
  const chunks = fitToFrameLimit("audioOutput", data);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.equal(chunk.contentId, "c1");
    assert.ok(Buffer.byteLength(JSON.stringify(["audioOutput", chunk])) + 2 <= MAX_FRAME_BYTES);
    // Every chunk decodes on its own to whole 16-bit samples.
    assert.equal(Buffer.from(chunk.content, "base64").length % 2, 0);
  }
  const rejoined = Buffer.concat(chunks.map((c) => Buffer.from(c.content, "base64")));
  assert.ok(rejoined.equals(pcm));
});

test("fitToFrameLimit truncates other oversized payloads", () => {
  const data = { toolName: "fetch", result: { text: "x".repeat(200_000) } };
  const [out] = fitToFrameLimit("toolResult", data);
  assert.equal(out.toolName, "fetch");
  assert.match(out.result.text, /\[truncated \d+ chars\]$/);
  assert.ok(Buffer.byteLength(JSON.stringify(["toolResult", out])) + 2 <= MAX_FRAME_BYTES);
});

test("Socket.IO works over a bare /ws upgrade with subprotocol auth", async (t) => {
  const server = http.createServer();
  installUpgradeUrlShim(server);
  server.prependListener("upgrade", (req) => markUpgrade(req));
  const io = new Server(server, {
    path: "/ws",
    transports: ["websocket"],
    wsEngine: AgentCoreWebSocketServer,
  });
  const gates: (number | undefined)[] = [];
  io.on("connection", (socket) => {
    gates.push(upgradeTimings(socket.request)?.gateMs);
    socket.on("echo", (d) => socket.emit("echo", d));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  t.after(() => new Promise<void>((resolve) => io.close(() => resolve())));

  const protocols = [`${AGENTCORE_SUBPROTOCOL}.dG9rZW4`, AGENTCORE_SUBPROTOCOL];

  // What AgentCore forwards: /ws with no query string.
  const first = await new Promise<{ protocol: string; frame: string }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, protocols);
    ws.once("message", (m) => {
      resolve({ protocol: ws.protocol, frame: String(m) });
      ws.close();
    });
    ws.once("error", reject);
  });
  assert.equal(first.protocol, AGENTCORE_SUBPROTOCOL);
  assert.match(first.frame, /^0\{"sid":/);

  // What clients send: socket.io-client with the runtime path and no trailing slash.
  const client = ioClient(`http://127.0.0.1:${port}`, {
    path: "/ws",
    addTrailingSlash: false,
    transports: ["websocket"],
    protocols,
  });
  t.after(() => client.close());
  const echoed = await new Promise((resolve) => {
    client.on("connect", () => client.emit("echo", { hi: 1 }));
    client.on("echo", resolve);
  });
  assert.deepEqual(echoed, { hi: 1 });
  // The readiness gate's duration is recorded on the upgrade request.
  assert.ok(gates.length >= 1 && gates.every((g) => typeof g === "number" && g >= 0));
});

test("loadAppSecrets fills unset variables only", async () => {
  process.env.SONIC_TEST_KEEP = "kept";
  delete process.env.SONIC_TEST_NEW;
  const fake = {
    send: async () => ({
      SecretString: JSON.stringify({ SONIC_TEST_KEEP: "replaced", SONIC_TEST_NEW: "new", N: 1 }),
    }),
  };
  const loaded = await loadAppSecrets("arn:test", fake as any);
  assert.deepEqual(loaded, ["SONIC_TEST_NEW"]);
  assert.equal(process.env.SONIC_TEST_KEEP, "kept");
  assert.equal(process.env.SONIC_TEST_NEW, "new");
  assert.deepEqual(await loadAppSecrets(undefined, fake as any), []);
});

test("groupsFromClaims parses HTTP API array claims", () => {
  assert.deepEqual(groupsFromClaims({ "cognito:groups": "[admins users]" }), ["admins", "users"]);
  assert.deepEqual(groupsFromClaims({ "cognito:groups": ["admins"] }), ["admins"]);
  assert.deepEqual(groupsFromClaims({}), []);
  assert.deepEqual(groupsFromClaims(undefined), []);
});

test("primeForSnapshot preloads without network access or errors", async () => {
  const { primeForSnapshot } = await import("../src/agentcore");
  assert.doesNotThrow(() => primeForSnapshot());
});

test("RestoreDetector reports a jump between wall and monotonic clocks", () => {
  const detector = new RestoreDetector(1_000_000, 1000);
  assert.equal(detector.check(1_000_000 + 500, 0), false); // drift below the threshold
  assert.equal(detector.check(1_000_000 + 60_000 + 10, 10), true); // a minute in the snapshot
  assert.equal(detector.restoredAt, 1_060_010);
  assert.equal(detector.snapshotGapMs, 60_000);
  assert.equal(detector.check(), true); // stays restored
});

test("sanitizeClientMetrics keeps only known, plausible phases", () => {
  assert.deepEqual(
    sanitizeClientMetrics({ client: "ios", connection: "reconnect", webSocketOpenMs: 812.4, handshakeMs: 930, connectMs: 1012, extra: 5 }),
    { client: "ios", connection: "reconnect", values: { WebSocketOpenMs: 812.4, HandshakeMs: 930, ConnectMs: 1012 } }
  );
  assert.deepEqual(
    sanitizeClientMetrics({ client: "Bad Name!", connectMs: 10, handshakeMs: -1, webSocketOpenMs: "x" }),
    { client: "unknown", connection: "new", values: { WebSocketOpenMs: undefined, HandshakeMs: undefined, ConnectMs: 10 } }
  );
  assert.equal(sanitizeClientMetrics({ client: "web" }), null);
  assert.equal(sanitizeClientMetrics({ connectMs: 1e9 }), null);
  assert.equal(sanitizeClientMetrics("nope"), null);
});

test("toMetricData emits rounded millisecond datums for defined values", () => {
  const ts = new Date(0);
  assert.deepEqual(toMetricData({ ConnectMs: 12.6, HandshakeMs: undefined, Bad: NaN }, { Client: "web" }, ts), [
    { MetricName: "ConnectMs", Value: 13, Unit: "Milliseconds", Dimensions: [{ Name: "Client", Value: "web" }], Timestamp: ts },
  ]);
});

test("SessionMetrics logs one line and publishes to CloudWatch when configured", async () => {
  const lines: string[] = [];
  const sent: any[] = [];
  const fakeClient = { send: async (cmd: any) => { sent.push(cmd.input); return {}; } };
  const metrics = new SessionMetrics({ log: (m: string) => lines.push(m), error: () => {} }, "Test/NS", fakeClient as any);
  metrics.publish("client", { Client: "web" }, { ConnectMs: 900 });
  await new Promise((r) => setImmediate(r));
  assert.match(lines[0], /^session-metrics \{"kind":"client","Client":"web","ConnectMs":900\}$/);
  assert.equal(sent[0].Namespace, "Test/NS");
  assert.equal(sent[0].MetricData[0].MetricName, "ConnectMs");

  const logOnly = new SessionMetrics({ log: () => {}, error: () => {} }, undefined);
  assert.doesNotThrow(() => logOnly.publish("client", {}, { ConnectMs: 1 }));
});

test("system prompt and history are sent as non-interactive context", async () => {
  const { S2SBidirectionalStreamClient } = await import("../src/client");
  const client = new S2SBidirectionalStreamClient({
    clientConfig: { region: "us-east-1", credentials: { accessKeyId: "x", secretAccessKey: "y" } },
  } as any);
  client.createStreamSession("s1");
  client.setupPromptStartEvent("s1");
  client.setupSystemPromptEvent("s1", undefined, "Be brief.");
  client.setupHistoryEvent("s1", undefined, [
    { role: "USER", message: "What's the capital of Italy?" },
    { role: "ASSISTANT", message: "Rome." },
  ]);
  const queue: any[] = (client as any).activeSessions.get("s1").stream.queue;
  const textStarts = queue
    .map((e) => e.event?.contentStart)
    .filter((c) => c?.type === "TEXT");
  assert.deepEqual(
    textStarts.map((c) => [c.role, c.interactive]),
    [["SYSTEM", false], ["USER", false], ["ASSISTANT", false]]
  );
  client.forceCloseSession("s1");
});

test("warmUp exercises each step and reports failures instead of throwing", async () => {
  const { warmUp } = await import("../src/warmup");
  const saved = { ...process.env };
  Object.assign(process.env, { AWS_ACCESS_KEY_ID: "x", AWS_SECRET_ACCESS_KEY: "y", AWS_EC2_METADATA_DISABLED: "true" });
  try {
    // An unresolvable region makes every call fail fast, offline.
    const result = await warmUp("memory", { AWS_REGION: "zz-test-9", APP_SECRET_ARN: "arn:test", API_NAME: "t" });
    assert.equal(result.type, "memory");
    assert.deepEqual(Object.keys(result.steps).sort(), ["dns", "secretsmanager", "ssm"]);
  } finally {
    process.env = saved;
  }
});
