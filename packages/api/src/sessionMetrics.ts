/**
 * Session start-up metrics: how long it takes from a client creating a new
 * runtime session to a usable Socket.IO connection.
 *
 * Client-reported phases (event "clientMetrics", measured from the moment the
 * client creates the session/connection):
 *   WebSocketOpenMs  until the HTTP 101 (TLS, auth, microVM restore, proxy)
 *   HandshakeMs      until Engine.IO's open packet (after the readiness gate)
 *   ConnectMs        until the Socket.IO connection is usable
 *
 * Server-side phases (inside the microVM):
 *   RestoreToUpgradeMs    snapshot restore detected -> WebSocket upgrade received
 *   ReadinessGateMs       upgrade accepted -> ping/pong round trip completed
 *   SecretsLoadMs         Secrets Manager read after the restore
 *   UpgradeToConnectedMs  upgrade received -> Socket.IO connection accepted
 *   McpInitMs             MCP tool initialization after the restore
 *
 * Each record is logged as one `session-metrics {json}` line and, when
 * METRICS_NAMESPACE is set, published to Amazon CloudWatch.
 */
import type { IncomingMessage } from "http";
import { performance } from "perf_hooks";
import {
  CloudWatchClient,
  PutMetricDataCommand,
  type MetricDatum,
} from "@aws-sdk/client-cloudwatch";

/**
 * Detects that the process was restored from an AgentCore Runtime V2 snapshot.
 * The monotonic clock doesn't advance while the snapshot is stored but the wall
 * clock does, so their difference jumps by the time spent in the snapshot.
 */
export class RestoreDetector {
  restoredAt?: number;
  snapshotGapMs?: number;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly baseline: number = Date.now() - performance.now(),
    private readonly thresholdMs = 1000
  ) {}

  /** Polls so the restore time is known even before the first request arrives. */
  start(intervalMs = 25): void {
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref();
  }

  check(now: number = Date.now(), monotonic: number = performance.now()): boolean {
    if (this.restoredAt !== undefined) return true;
    const jump = now - monotonic - this.baseline;
    if (jump <= this.thresholdMs) return false;
    this.restoredAt = now;
    this.snapshotGapMs = jump;
    if (this.timer) clearInterval(this.timer);
    return true;
  }
}

/** Per-connection timestamps carried on the upgrade request. */
export interface UpgradeTimings {
  upgradeAt: number;
  gateMs?: number;
  gateResult?: string;
}

const TIMINGS = Symbol("sonicUpgradeTimings");

export function markUpgrade(req: IncomingMessage, now = Date.now()): UpgradeTimings {
  const timings: UpgradeTimings = { upgradeAt: now };
  (req as any)[TIMINGS] = timings;
  return timings;
}

export function upgradeTimings(req: IncomingMessage | undefined): UpgradeTimings | undefined {
  return req ? (req as any)[TIMINGS] : undefined;
}

export type MetricValues = Record<string, number | undefined>;

/** Converts finite, non-negative values to CloudWatch datums in milliseconds. */
export function toMetricData(
  values: MetricValues,
  dimensions: Record<string, string>,
  timestamp = new Date()
): MetricDatum[] {
  const dims = Object.entries(dimensions).map(([Name, Value]) => ({ Name, Value }));
  return Object.entries(values)
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .map(([MetricName, Value]) => ({
      MetricName,
      Value: Math.round(Value as number),
      Unit: "Milliseconds",
      Dimensions: dims,
      Timestamp: timestamp,
    }));
}

/** Accepts only the known client phases, as non-negative numbers below one hour. */
export function sanitizeClientMetrics(data: unknown): {
  values: MetricValues;
  client: string;
  connection: string;
} | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 3_600_000 ? v : undefined;
  const values = {
    WebSocketOpenMs: num(d.webSocketOpenMs),
    HandshakeMs: num(d.handshakeMs),
    ConnectMs: num(d.connectMs),
  };
  if (values.ConnectMs === undefined) return null;
  const client = typeof d.client === "string" && /^[a-z]{1,16}$/.test(d.client) ? d.client : "unknown";
  const connection = d.connection === "reconnect" ? "reconnect" : "new";
  return { values, client, connection };
}

type Log = { log: (...args: any[]) => void; error: (...args: any[]) => void };

export class SessionMetrics {
  private readonly client?: CloudWatchClient;

  constructor(
    private readonly logger: Log,
    private readonly namespace: string | undefined = process.env.METRICS_NAMESPACE,
    client?: CloudWatchClient
  ) {
    // Created up front so it's part of the V2 snapshot; credentials resolve on first use.
    this.client = namespace ? (client ?? new CloudWatchClient({})) : undefined;
  }

  publish(kind: string, dimensions: Record<string, string>, values: MetricValues, extra: object = {}): void {
    this.logger.log(`session-metrics ${JSON.stringify({ kind, ...dimensions, ...values, ...extra })}`);
    if (!this.client || !this.namespace) return;
    const MetricData = toMetricData(values, dimensions);
    if (!MetricData.length) return;
    this.client
      .send(new PutMetricDataCommand({ Namespace: this.namespace, MetricData }))
      .catch((err) => this.logger.error("Failed to publish session metrics:", err));
  }
}
