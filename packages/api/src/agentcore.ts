/**
 * Adapters that let the unchanged Socket.IO server run behind the
 * Amazon Bedrock AgentCore Runtime WebSocket endpoint
 * (wss://bedrock-agentcore.<region>.amazonaws.com/runtimes/<arn>/ws).
 *
 * AgentCore differs from a plain reverse proxy in four ways:
 *  1. Every upgrade reaches the container as `/ws`. The query string that
 *     Engine.IO needs (`EIO`, `transport`) is stripped.
 *  2. Browsers authenticate with the `base64UrlBearerAuthorization`
 *     subprotocol, so the handshake must answer with that subprotocol.
 *  3. Frames the container sends right after the upgrade can be lost while
 *     the platform finishes the client side of the handshake. We hold the
 *     first Engine.IO frame until a ping/pong round trip proves the path is open.
 *  4. Frames larger than 64 KB close the connection.
 */
import type { IncomingMessage, Server as HttpServer } from "http";
import type { Duplex } from "stream";
import * as tls from "tls";
import { WebSocket, WebSocketServer, ServerOptions } from "ws";
import { upgradeTimings } from "./sessionMetrics";

export const AGENTCORE_WS_PATH = "/ws";
export const AGENTCORE_SUBPROTOCOL = "base64UrlBearerAuthorization";
/** AgentCore closes the connection for frames over 64 KB; keep a margin for framing. */
export const MAX_FRAME_BYTES = 60 * 1024;

export const isAgentCoreRuntime = (): boolean =>
  process.env.AGENTCORE_RUNTIME === "1";

/**
 * Restores the URL Engine.IO expects for upgrades AgentCore forwarded to `/ws`.
 * Other paths are returned unchanged.
 */
export function rewriteUpgradeUrl(url: string): string {
  const parsed = new URL(url, "http://internal");
  if (parsed.pathname !== AGENTCORE_WS_PATH && parsed.pathname !== `${AGENTCORE_WS_PATH}/`) {
    return url;
  }
  parsed.pathname = `${AGENTCORE_WS_PATH}/`;
  if (!parsed.searchParams.has("EIO")) parsed.searchParams.set("EIO", "4");
  if (!parsed.searchParams.has("transport")) parsed.searchParams.set("transport", "websocket");
  return parsed.pathname + parsed.search;
}

/** Must run before Socket.IO's own upgrade listener, so it is prepended. */
export function installUpgradeUrlShim(server: HttpServer): void {
  server.prependListener("upgrade", (req: IncomingMessage) => {
    req.url = rewriteUpgradeUrl(req.url ?? "/");
  });
}

export function selectSubprotocol(protocols: Set<string>): string | false {
  return protocols.has(AGENTCORE_SUBPROTOCOL) ? AGENTCORE_SUBPROTOCOL : false;
}

/**
 * Resolves once the client answers a WebSocket ping (browsers and URLSession
 * answer pings automatically), or after `timeoutMs` as a fallback.
 */
export function waitForRoundTrip(
  ws: Pick<WebSocket, "ping" | "once" | "off" | "readyState">,
  { intervalMs = 50, timeoutMs = 3000 } = {}
): Promise<"pong" | "timeout" | "closed"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (why: "pong" | "timeout" | "closed") => {
      if (settled) return;
      settled = true;
      clearInterval(interval);
      clearTimeout(timeout);
      ws.off("pong", onPong);
      ws.off("close", onClose);
      resolve(why);
    };
    const onPong = () => finish("pong");
    const onClose = () => finish("closed");
    const ping = () => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    };
    ws.once("pong", onPong);
    ws.once("close", onClose);
    const interval = setInterval(ping, intervalMs);
    const timeout = setTimeout(() => finish("timeout"), timeoutMs);
    ping();
  });
}

/** `ws` server used by Engine.IO through Socket.IO's `wsEngine` option. */
export class AgentCoreWebSocketServer extends WebSocketServer {
  constructor(options: ServerOptions = {}) {
    super({ ...options, handleProtocols: selectSubprotocol });
  }

  handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    upgradeHead: Buffer,
    callback: (client: WebSocket, request: IncomingMessage) => void
  ): void {
    super.handleUpgrade(request, socket, upgradeHead, (client, req) => {
      const started = Date.now();
      void waitForRoundTrip(client).then((why) => {
        const timings = upgradeTimings(req);
        if (timings) {
          timings.gateMs = Date.now() - started;
          timings.gateResult = why;
        }
        if (why !== "closed") callback(client, req);
      });
    });
  }
}

/**
 * Runtime V2 keeps process memory from the snapshot but drops the page cache, so code and
 * data first used after the restore are read from the image again, in every session.
 * Load the pieces the first AWS and TLS calls need while the snapshot is being prepared.
 */
export function primeForSnapshot(): void {
  // Builds Node's bundled root certificate store in memory.
  tls.createSecureContext();
  // The default credential chain imports its providers on first use.
  for (const id of [
    "@aws-sdk/credential-provider-env",
    "@aws-sdk/credential-provider-http",
    "@aws-sdk/credential-provider-ini",
    "@aws-sdk/credential-provider-process",
    "@aws-sdk/credential-provider-sso",
    "@aws-sdk/credential-provider-web-identity",
    "@smithy/credential-provider-imds",
  ]) {
    try {
      require(id);
    } catch {
      // Not installed: the chain won't use it either.
    }
  }
}

/** Number of base64 characters that encode whole 16-bit samples (8 chars = 6 bytes = 3 samples). */
const BASE64_SAMPLE_ALIGNMENT = 8;

const serializedSize = (event: string, data: unknown): number =>
  // Socket.IO frame: 42["event",<data>]
  Buffer.byteLength(JSON.stringify([event, data ?? null])) + 2;

function truncateStrings(value: unknown, maxLength: number): unknown {
  if (typeof value === "string") {
    return value.length > maxLength
      ? `${value.slice(0, maxLength)}… [truncated ${value.length - maxLength} chars]`
      : value;
  }
  if (Array.isArray(value)) return value.map((v) => truncateStrings(v, maxLength));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, truncateStrings(v, maxLength)])
    );
  }
  return value;
}

/**
 * Splits or trims a payload so each Socket.IO frame stays under `limit` bytes.
 *  - `audioOutput` is split into consecutive chunks with the same fields, which
 *    clients already play back in order.
 *  - Any other oversized payload has its long strings truncated (marked as such).
 */
export function fitToFrameLimit(
  event: string,
  data: any,
  limit: number = MAX_FRAME_BYTES
): any[] {
  if (serializedSize(event, data) <= limit) return [data];

  if (event === "audioOutput" && typeof data?.content === "string") {
    const overhead = serializedSize(event, { ...data, content: "" });
    const room = limit - overhead;
    const chunkLength = Math.max(
      BASE64_SAMPLE_ALIGNMENT,
      room - (room % BASE64_SAMPLE_ALIGNMENT)
    );
    const chunks: any[] = [];
    for (let i = 0; i < data.content.length; i += chunkLength) {
      chunks.push({ ...data, content: data.content.slice(i, i + chunkLength) });
    }
    return chunks;
  }

  let maxLength = limit;
  let trimmed: unknown = data;
  while (maxLength > 64 && serializedSize(event, trimmed) > limit) {
    maxLength = Math.floor(maxLength / 2);
    trimmed = truncateStrings(data, maxLength);
  }
  return [trimmed];
}
