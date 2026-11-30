/**
 * Entry point for deployments that keep third-party API keys in AWS Secrets Manager.
 *
 * When APP_SECRET_ARN is set, the secret (a JSON object of KEY: "value" pairs)
 * is loaded into process.env before the server and its tools are imported,
 * because several tools read their keys at construction time.
 * Variables already set in the environment win. If the secret can't be read,
 * the process exits rather than starting with tools silently misconfigured.
 */
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";

export async function loadAppSecrets(
  secretId: string | undefined = process.env.APP_SECRET_ARN,
  client: Pick<SecretsManagerClient, "send"> = new SecretsManagerClient({})
): Promise<string[]> {
  if (!secretId) return [];
  const { SecretString } = await client.send(
    new GetSecretValueCommand({ SecretId: secretId })
  );
  if (!SecretString) throw new Error("App secret has no string value");
  const values = JSON.parse(SecretString) as Record<string, unknown>;
  const loaded: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string" && process.env[key] === undefined) {
      process.env[key] = value;
      loaded.push(key);
    }
  }
  return loaded;
}

if (require.main === module) {
  // On AgentCore Runtime the server loads the secret per session instead (see server.ts),
  // because V2 snapshots the process: anything loaded here would be frozen in the snapshot.
  const preload = process.env.AGENTCORE_RUNTIME === "1" ? Promise.resolve([]) : loadAppSecrets();
  preload.then(
    (keys) => {
      if (keys.length) console.log(`Loaded ${keys.length} settings from Secrets Manager`);
      require("./server");
    },
    (err) => {
      console.error("Failed to load app secrets:", err instanceof Error ? err.message : err);
      process.exit(1);
    }
  );
}
