# Running Sonic Chat on AgentCore Runtime V2

This document describes how the Socket.IO voice server runs on [Amazon Bedrock AgentCore Runtime](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agents-tools-runtime.html) with platform version V2. It covers what was changed to make sessions start fast and safely from a snapshot, and what was measured along the way. For deployment steps, see [Deploy on Amazon Bedrock AgentCore Runtime](../README.md#deploy-on-amazon-bedrock-agentcore-runtime) in the README.

## Contents

- [Summary](#summary)
- [One runtime session per chat](#one-runtime-session-per-chat)
- [Socket.IO over the runtime's WebSocket endpoint](#socketio-over-the-runtimes-websocket-endpoint)
- [Platform version V2: what changes with snapshots](#platform-version-v2-what-changes-with-snapshots)
- [Conversation memory](#conversation-memory)
- [Measuring session start-up](#measuring-session-start-up)
- [Measurements](#measurements)
- [Problems found along the way](#problems-found-along-the-way)
- [Open points](#open-points)
- [Where the code is](#where-the-code-is)

## Summary

- **A chat is one runtime session, and one microVM.** The app opens the session when it starts. Starting and stopping the mic only opens and closes Nova Sonic streams inside it, and the server remembers the chat between them. "New conversation" opens a new session.
- **Clients keep the existing Socket.IO protocol.** The container adapts Engine.IO to the runtime's fixed `/ws` path. It holds back its first frame until the platform's proxy is ready, and keeps every frame under the 64 KB limit.
- **The server is written for V2 snapshots:**
  - Random values and TLS keys differ between sessions.
  - Data that can change between deployments (API keys, MCP tools) loads after the restore.
  - Code that every session needs is loaded before the snapshot, using the build warmup hook.
- **Every connection is timed.** Clients and the server report the phases of a new connection to CloudWatch, with a dashboard.

## One runtime session per chat

| User action | What happens |
| --- | --- |
| Open the app | The client creates a runtime session ID and connects to `wss://bedrock-agentcore.<region>.amazonaws.com/runtimes/<arn>/ws`. AgentCore restores a microVM from the snapshot, and the server loads the API keys and MCP tools. No model stream is open yet. |
| Tap to talk | The client sends `sessionStart`, `promptStart`, `systemPrompt`, `history` (only if the chat has messages) and `audioStart`, then the microphone audio. The server opens a Nova Sonic bidirectional stream and adds what it remembers of the chat as history. |
| Tap to stop | The client sends `stopAudio`. The server closes the stream and keeps the transcript. The socket and the microVM stay open. |
| Tap to talk again | The server opens a new stream on the same microVM and adds the remembered chat. There's no reconnect and no new restore. |
| New conversation | The client stops any active stream, drops queued audio, clears the chat and connects with a new runtime session ID. The old session ends after the idle timeout (3 minutes). |
| Network drop | Socket.IO reconnects with the same session ID, so it returns to the same microVM and its memory. |

Before this change, both clients closed the socket and reconnected after every stop. Each conversation then needed a new microVM, and the chat history lived only on the phone. The cause was on the server: it registered its per-conversation handlers inside `sessionStart`, so a second conversation on the same socket would have registered them twice. Each socket now registers its handlers once, and they act on the current stream.

Session lifecycle settings (in `packages/cdk/lib/agentcore-stack.ts`):

- **`idleRuntimeSessionTimeout`, 3 minutes.** An open socket keeps the session busy: `/ping` returns `HealthyBusy` while a client is connected, and WebSocket traffic resets the idle timer. The timeout only applies after the client leaves.
- **`maxLifetime`, 8 hours.** This is the platform maximum. If the microVM is gone, the client's history is used again.

## Socket.IO over the runtime's WebSocket endpoint

The runtime's default endpoint forwards WebSocket upgrades to `/ws` on port 8080 inside the container. A spike runtime established these facts before the implementation:

| Finding | Consequence |
| --- | --- |
| The client's path must be `/runtimes/<arn>/ws` exactly. A trailing slash (`/ws/`, Socket.IO's default) returns HTTP 400. | Clients set `addTrailingSlash: false`. |
| The upgrade reaches the container as a bare `/ws`. The query string Engine.IO needs (`EIO`, `transport`) is stripped. | `installUpgradeUrlShim` rewrites the request URL before Engine.IO sees it. |
| Browsers authenticate with the `base64UrlBearerAuthorization` subprotocol. Native clients can send `Authorization: Bearer`. Anonymous connections get 403. | The `ws` server answers with the sentinel subprotocol. |
| Frames the container sends right after the upgrade are lost. The proxy is still completing the client side of the handshake, so Engine.IO's open packet never arrives (3 of 3 attempts). | `AgentCoreWebSocketServer` holds the first frame until a WebSocket ping/pong round trip completes. Browsers and `URLSession` answer pings automatically. There's a 3 s fallback. |
| A 50 KB frame passes; a 70 KB frame closes the connection (the limit is 64 KB). A burst of 1,000 small messages arrived intact. | `fitToFrameLimit` splits `audioOutput` on whole 16-bit samples, and truncates long strings in other oversized events. |

Session endpoints, the runtime feature that proxies any path to a session, would have kept `/socket.io/` unchanged. But they accept only header or SigV4 authentication. In the spike, the browser subprotocol token returned 403, and so did the CORS preflight, which carries no credentials. Browsers can't set headers on a WebSocket, so the default endpoint with the adapters above was the simpler choice.

## Platform version V2: what changes with snapshots

On V2, AgentCore starts the server once per runtime version, takes a snapshot after its health check passes, and starts every session by restoring that snapshot. Memory, open handles and timers carry over. The page cache, random-number state and the monotonic clock don't, or come back shared between sessions. This section follows the [V2 optimization guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-v2-optimize.html), and measurements from a separate V2 snapshot study.

### Random values and TLS

Every session restores the same memory, including random-number state.

- **Snapshot-safe OpenSSL.** The image's runtime stage is Amazon Linux 2023 with `openssl-snapsafe-libs`. AL2023's `nodejs22` uses the system OpenSSL (`node_shared_openssl` is `true`), so Node's `crypto` and TLS reseed after each restore. The official Node images bundle their own OpenSSL, which doesn't reseed.
- **Random IDs.**
  - Conversation, prompt and content IDs use `randomUUID({ disableEntropyCache: true })` (`src/utils/ids.ts`). Node's cache would otherwise hand out the same pre-snapshot values in every session.
  - Engine.IO session IDs come from the same function (`io.engine.generateId`).
  - Socket.IO's own IDs come from a random pool that is filled on first use, which happens after the restore.
- **`Math.random` is still the same in every session.** Nothing in the app depends on it. The AWS SDK uses it for retry jitter, so retries from many new sessions would line up.

### Data that can change between deployments

The deployment builds the snapshot while the Secrets Manager secret still holds only its placeholder, so anything loaded at startup would be stale or empty. The server loads these after the restore, once per process:

- **API keys** from Secrets Manager (`loadAppSecrets`). Tools read their keys when they're called, not at construction.
- **MCP tools**: configuration from SSM, and their OAuth tokens and refresh timers.

The work starts as soon as the WebSocket upgrade arrives, so it overlaps the readiness check. The Socket.IO connection is accepted only once both have finished. The MCP tools must be registered before the first `promptStart`, and the conversation handlers can't wait for them: an `await` there let `systemPrompt` reach Nova Sonic before `promptStart`.

As a result, a new conversation picks up changes to keys or MCP tools without a redeploy.

### Code every session needs

Memory carries over from the snapshot, but files have to be read again from the image. On an image that hasn't been used for a while, each small file takes about 100 ms. Node's `require` is synchronous, so loading code at that point blocks the event loop, and with it the readiness check's pong.

- **Before the snapshot** (`primeForSnapshot`), the server builds Node's bundled TLS root store and loads the AWS SDK credential-provider modules, which the default chain otherwise imports on first use.
- **Build warmup hook** (`POST /warmup`, in `src/warmup.ts`). It's configured with `buildHooks.warmup` and runs the start-up calls a session makes (DNS, Secrets Manager `DescribeSecret`, SSM `GetParameter`) twice:
  - The `memory` call runs before the snapshot, so the code those calls load is in every session.
  - The `disk` call runs after a test restore, so AgentCore can make the files a session reads fast.

  It uses throwaway clients, destroys them so no sockets end up in the snapshot, and keeps no values. Each step has a 15 s timeout, because the two calls share a 120 s budget and a failed hook fails the deployment.

### Clocks

The monotonic clock doesn't advance while a snapshot is stored. Durations in the metrics use the wall clock. `RestoreDetector` uses the gap between the two clocks to tell when the process was restored, and how long it spent in the snapshot.

## Conversation memory

The server already kept a transcript of each Nova Sonic stream, so it could renew a stream that reaches the model's time limit. Behind AgentCore, the process keeps the transcript of the last stream (`getConversationHistory`) and gives it to the next stream as history. A `history` event from the client is used only when the server has nothing yet: a new chat, or a replaced microVM.

History and the system prompt are sent with `interactive: false`. The code previously sent them with `interactive: true`, which Nova 2 Sonic treats as text the user just typed. The model then answered the last question in the history again at the start of each conversation.

## Measuring session start-up

Each connection reports its phases. `packages/api/src/sessionMetrics.ts` explains them in detail.

| Metric | Measured by | From → to |
| --- | --- | --- |
| `WebSocketOpenMs` | client | the client creates the session/connection → HTTP 101. This covers TLS, token check, session placement and restore, and the proxy. |
| `HandshakeMs` | client | → Engine.IO open packet, which is sent after the readiness check |
| `ConnectMs` | client | → Socket.IO connected, ready to use |
| `RestoreToUpgradeMs` | server | snapshot restore detected → WebSocket upgrade received |
| `ReadinessGateMs` | server | upgrade accepted → ping/pong round trip done |
| `SecretsLoadMs`, `McpInitMs` | server | per-session loading after the restore |
| `UpgradeToConnectedMs` | server | upgrade received → Socket.IO connection accepted |
| `EventLoopMaxDelayMs` | server | the longest event-loop stall during the first connection |

- **How clients report:** they send their phases in a `clientMetrics` event, with `Client` (`web`, `ios`) and `Connection` (`new`, `reconnect`) as dimensions.
- **Where it goes:** the server publishes everything to CloudWatch under `SonicChat/<apiName>`, and writes one `session-metrics {…}` log line per record.
- **Module diagnostics:** for the first connection after a restore, the log line also counts the modules loaded after the upgrade, and lists a sample of them.
- **Dashboard:** `<apiName>-session-start` shows p50 and p90 for each phase. The stack outputs a link to it (`SessionStartDashboardUrl`).

A CloudWatch Logs Insights query over the runtime's log group:

```
fields @timestamp, message
| filter message like "session-metrics"
| parse message "session-metrics *" as record
| sort @timestamp desc
```

## Measurements

These come from an iPhone in Europe, connecting to `us-east-1`. All values are in milliseconds.

| Connection | WS open | Handshake | Connected | Readiness check | API keys | Upgrade → connected |
| --- | --- | --- | --- | --- | --- | --- |
| New session, warm image | 2,263 | 2,479 | 2,677 | 252 | 148 | 468 |
| Reconnect to a running session | 1,057 | 1,278 | 1,464 | 246 | – | 440 |
| New session, first after a deploy | 2,390 | 4,379 | 5,334 | 1,807 | 2,371 | 2,898 |
| New session, first after a quiet night | 2,242 | 5,416 | 7,157 | 2,996 | 4,017 | 4,950 |

- **The cold rows were measured before the build warmup hook existed.** Loading the API keys took seconds there because the SDK code was read from a cold image. That also blocked the event loop, so the readiness check only finished when the loading did. These first connections are what the hook targets; their timings with it haven't been measured yet.
- **About 2.2 s is spent before the upgrade reaches the container,** and that part is outside the application. The restore itself took about 80 ms (`RestoreToUpgradeMs`), and reconnecting to a running session still took about 1 s to open the WebSocket.
- **The server's part is about 0.45 s.** It consists of two round trips: the readiness check, and Socket.IO's connect.

## Problems found along the way

- **Handlers registered on every `sessionStart`.** Clients worked around this by reconnecting after every stop; see [One runtime session per chat](#one-runtime-session-per-chat).
- **Event order.** Nova Sonic requires `promptStart` before the system prompt, history and audio that refer to it. The handlers queue their events synchronously, in arrival order. Several Socket.IO packets often arrive in one network read, so awaiting anything first, even a promise that has already resolved, lets later packets overtake earlier ones. Bedrock then rejects them with "No open prompt found for prompt name".
- **`interactive: true` on history.** The model answered old questions again; see [Conversation memory](#conversation-memory).
- **`HOST` default.** The server now listens on `127.0.0.1` unless `HOST` is set. Both container images set `HOST=0.0.0.0`.

## Open points

- **The ~2.2 s before the upgrade** is spent in TLS, authentication and session placement in AgentCore. Clients hide it by opening the session when the app starts, and again after "New conversation".
- **Ending sessions sooner:** "New conversation" could call `StopRuntimeSession` instead of waiting for the 3-minute idle timeout.
- **Resource configuration:** V2 bills per use by default. A committed baseline (`resourceConfigurations`) costs less per hour, if the session's typical memory and CPU use is known; see the `CPUUsed-vCPUHours` and `MemoryUsed-GBHours` metrics.
- **Small-message latency:** the snapshot study saw small streamed HTTP events held back until about 1 KB had built up. This hasn't been measured for WebSocket frames, which would matter for transcript text.

## Where the code is

| File | What it does |
| --- | --- |
| `packages/api/src/agentcore.ts` | The `/ws` URL shim, subprotocol and readiness check, frame-size limit, and preparation before the snapshot |
| `packages/api/src/server.ts` | Per-session preparation after the restore, per-socket conversation handlers, chat memory, `/ping`, `/warmup` |
| `packages/api/src/warmup.ts` | The build warmup hook |
| `packages/api/src/sessionMetrics.ts` | The restore detector and the start-up metrics |
| `packages/api/src/utils/ids.ts` | Random IDs that are safe to use after a snapshot restore |
| `packages/api/Dockerfile.agentcore` | Amazon Linux 2023 image with the snapshot-safe OpenSSL |
| `packages/cdk/lib/agentcore-stack.ts` | Runtime (V2, warmup hook, lifecycle), metrics permissions, dashboard |
| `packages/web/src/lib/connectionTiming.ts`, `SonicChat/Shared/Networking/ConnectionTiming.swift` | Client-side connection timing |
