import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { agentCoreSocketTarget, parseBackendConfig } from "../src/lib/backendConfig.ts";
import {
  authorizeUrl,
  bearerSubprotocols,
  needsRenewal,
  pkceChallenge,
  tokensFromResponse,
} from "../src/lib/cognitoAuth.ts";

const cfg = {
  mode: "agentcore",
  region: "us-east-1",
  runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/sonic_ac-abc123",
  cognito: { domain: "users.auth.us-east-1.amazoncognito.com", clientId: "client123" },
};

test("parseBackendConfig accepts a complete AgentCore config and falls back otherwise", () => {
  assert.deepEqual(parseBackendConfig(cfg), cfg);
  assert.deepEqual(parseBackendConfig(null), { mode: "server" });
  assert.deepEqual(parseBackendConfig({ mode: "agentcore", region: "us-east-1" }), { mode: "server" });
});

test("agentCoreSocketTarget encodes the runtime ARN into the /ws path", () => {
  assert.deepEqual(agentCoreSocketTarget(cfg), {
    url: "wss://bedrock-agentcore.us-east-1.amazonaws.com",
    path: "/runtimes/arn%3Aaws%3Abedrock-agentcore%3Aus-east-1%3A111122223333%3Aruntime%2Fsonic_ac-abc123/ws",
  });
});

test("bearerSubprotocols carries the token base64url-encoded plus the sentinel", () => {
  const [carrier, sentinel] = bearerSubprotocols("header.payload+/=.sig");
  assert.equal(sentinel, "base64UrlBearerAuthorization");
  const encoded = carrier.replace("base64UrlBearerAuthorization.", "");
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(encoded, "base64url").toString(), "header.payload+/=.sig");
});

test("pkceChallenge is the base64url SHA-256 of the verifier", async () => {
  const verifier = "verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
  assert.equal(await pkceChallenge(verifier), createHash("sha256").update(verifier).digest("base64url"));
});

test("authorizeUrl requests the code flow with S256 PKCE", () => {
  const url = new URL(authorizeUrl(cfg.cognito, { redirectUri: "https://app.example.com/", state: "s1", challenge: "c1" }));
  assert.equal(url.origin + url.pathname, "https://users.auth.us-east-1.amazoncognito.com/oauth2/authorize");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "client123");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), "openid email profile");
});

test("token bookkeeping keeps the refresh token and renews early", () => {
  const t = tokensFromResponse({ access_token: "a", expires_in: 3600 }, 1_000, "r-old");
  assert.deepEqual(t, { accessToken: "a", idToken: undefined, refreshToken: "r-old", expiresAt: 3_601_000 });
  assert.equal(needsRenewal(t, 1_000), false);
  assert.equal(needsRenewal(t, 3_601_000 - 4 * 60 * 1000), true);
});
