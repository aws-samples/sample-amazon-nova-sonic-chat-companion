import { loadBackendConfig } from "./backendConfig.ts";
import { beginLogin, getAccessToken } from "./cognitoAuth.ts";

/**
 * fetch() for the app's own REST API (/api/...). Behind AgentCore the API is
 * served by API Gateway with a Cognito JWT authorizer, so the access token is
 * attached here. With the classic server the load balancer cookie is enough.
 */
export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const cfg = await loadBackendConfig();
  if (cfg.mode !== "agentcore") return fetch(input, init);

  const token = await getAccessToken(cfg.cognito);
  if (!token) return beginLogin(cfg.cognito);
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  const res = await fetch(input, { ...init, headers });
  if (res.status === 401) return beginLogin(cfg.cognito);
  return res;
}
