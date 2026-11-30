/**
 * Amazon Cognito sign-in for the AgentCore deployment: the OAuth 2.0
 * authorization code flow with PKCE against the user pool's managed login,
 * for a public app client (no client secret in the browser).
 *
 * Tokens are kept in localStorage so a refresh token can renew the session
 * across reloads, similar to the load balancer's 7-day session cookie.
 */
import type { AgentCoreBackendConfig } from "./backendConfig.ts";

type CognitoConfig = AgentCoreBackendConfig["cognito"];

export interface StoredTokens {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

const TOKENS_KEY = "sonic-auth-tokens";
const PKCE_KEY = "sonic-auth-pkce";
/** Renew this long before expiry so a connection never starts with a dying token. */
const RENEW_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_SCOPES = ["openid", "email", "profile"];

export const AGENTCORE_SUBPROTOCOL = "base64UrlBearerAuthorization";

export function base64UrlEncode(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Subprotocols that carry a bearer token through a browser WebSocket handshake. */
export function bearerSubprotocols(accessToken: string): string[] {
  return [`${AGENTCORE_SUBPROTOCOL}.${base64UrlEncode(accessToken)}`, AGENTCORE_SUBPROTOCOL];
}

export function randomString(byteLength = 32): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

export const redirectUri = (origin: string) => `${origin}/`;

export function authorizeUrl(
  cfg: CognitoConfig,
  params: { redirectUri: string; state: string; challenge: string }
): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: params.redirectUri,
    scope: (cfg.scopes ?? DEFAULT_SCOPES).join(" "),
    state: params.state,
    code_challenge: params.challenge,
    code_challenge_method: "S256",
  });
  return `https://${cfg.domain}/oauth2/authorize?${q}`;
}

export function tokensFromResponse(
  body: { access_token: string; id_token?: string; refresh_token?: string; expires_in: number },
  now: number,
  previousRefreshToken?: string
): StoredTokens {
  return {
    accessToken: body.access_token,
    idToken: body.id_token,
    refreshToken: body.refresh_token ?? previousRefreshToken,
    expiresAt: now + body.expires_in * 1000,
  };
}

export const needsRenewal = (tokens: StoredTokens, now: number) =>
  tokens.expiresAt - now < RENEW_MARGIN_MS;

// ---- Browser-only helpers below -------------------------------------------

function readTokens(): StoredTokens | null {
  try {
    return JSON.parse(localStorage.getItem(TOKENS_KEY) ?? "null");
  } catch {
    return null;
  }
}

const writeTokens = (t: StoredTokens | null) =>
  t ? localStorage.setItem(TOKENS_KEY, JSON.stringify(t)) : localStorage.removeItem(TOKENS_KEY);

async function tokenRequest(cfg: CognitoConfig, form: Record<string, string>) {
  const res = await fetch(`https://${cfg.domain}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.clientId, ...form }),
  });
  if (!res.ok) throw new Error(`Token request failed (${res.status})`);
  return res.json();
}

/** Sends the browser to the managed login page. */
export async function beginLogin(cfg: CognitoConfig): Promise<never> {
  const verifier = randomString(48);
  const state = randomString(16);
  sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state }));
  window.location.assign(
    authorizeUrl(cfg, {
      redirectUri: redirectUri(window.location.origin),
      state,
      challenge: await pkceChallenge(verifier),
    })
  );
  return new Promise<never>(() => {});
}

/** Exchanges `?code=` after the login redirect. Returns true if it handled a callback. */
export async function completeLoginIfCallback(cfg: CognitoConfig): Promise<boolean> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code && !url.searchParams.has("error")) return false;

  const saved = JSON.parse(sessionStorage.getItem(PKCE_KEY) ?? "null");
  sessionStorage.removeItem(PKCE_KEY);
  url.search = "";
  window.history.replaceState(null, "", url.toString());

  if (!code || !saved || saved.state !== state) return false;
  const body = await tokenRequest(cfg, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri(window.location.origin),
    code_verifier: saved.verifier,
  });
  writeTokens(tokensFromResponse(body, Date.now()));
  return true;
}

let refreshing: Promise<string | null> | undefined;

/** A valid access token, refreshed if it's close to expiry, or null if the user must sign in. */
export async function getAccessToken(cfg: CognitoConfig): Promise<string | null> {
  const tokens = readTokens();
  if (!tokens) return null;
  if (!needsRenewal(tokens, Date.now())) return tokens.accessToken;
  if (!tokens.refreshToken) return null;
  refreshing ??= tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: tokens.refreshToken })
    .then((body) => {
      const next = tokensFromResponse(body, Date.now(), tokens.refreshToken);
      writeTokens(next);
      return next.accessToken;
    })
    .catch(() => {
      writeTokens(null);
      return null;
    })
    .finally(() => {
      refreshing = undefined;
    });
  return refreshing;
}

export function signOut(cfg: CognitoConfig): void {
  writeTokens(null);
  const q = new URLSearchParams({ client_id: cfg.clientId, logout_uri: redirectUri(window.location.origin) });
  window.location.assign(`https://${cfg.domain}/logout?${q}`);
}
