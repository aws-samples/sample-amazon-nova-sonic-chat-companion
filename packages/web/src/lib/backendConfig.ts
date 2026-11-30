/**
 * Which backend the web app talks to.
 *
 * - "server": the Socket.IO server that also serves this app (local dev, ECS
 *   behind the load balancer). The default when no /config.json exists.
 * - "agentcore": Amazon Bedrock AgentCore Runtime. The deployment writes
 *   /config.json with the runtime and Cognito settings.
 */
export interface AgentCoreBackendConfig {
  mode: "agentcore";
  region: string;
  runtimeArn: string;
  qualifier?: string;
  cognito: {
    /** Hosted login domain, e.g. "my-users.auth.us-east-1.amazoncognito.com". */
    domain: string;
    clientId: string;
    scopes?: string[];
  };
}

export type BackendConfig = { mode: "server" } | AgentCoreBackendConfig;

export function parseBackendConfig(value: unknown): BackendConfig {
  const v = value as Partial<AgentCoreBackendConfig> | null;
  if (
    v?.mode === "agentcore" &&
    typeof v.region === "string" &&
    typeof v.runtimeArn === "string" &&
    typeof v.cognito?.domain === "string" &&
    typeof v.cognito?.clientId === "string"
  ) {
    return v as AgentCoreBackendConfig;
  }
  return { mode: "server" };
}

let pending: Promise<BackendConfig> | undefined;

export function loadBackendConfig(): Promise<BackendConfig> {
  pending ??= fetch("/config.json", { cache: "no-store" })
    .then(async (res) => {
      const type = res.headers.get("content-type") ?? "";
      if (!res.ok || !type.includes("json")) return { mode: "server" } as const;
      return parseBackendConfig(await res.json());
    })
    .catch(() => ({ mode: "server" }) as const);
  return pending;
}

/** WebSocket origin and Socket.IO path for an AgentCore runtime's /ws endpoint. */
export function agentCoreSocketTarget(cfg: AgentCoreBackendConfig) {
  return {
    url: `wss://bedrock-agentcore.${cfg.region}.amazonaws.com`,
    path: `/runtimes/${encodeURIComponent(cfg.runtimeArn)}/ws`,
  };
}
