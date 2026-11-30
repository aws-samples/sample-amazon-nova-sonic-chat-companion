/**
 * AgentCore Runtime V2 build warmup hook (POST /warmup).
 *
 * AgentCore calls it twice while preparing a runtime version:
 *  - "memory": before the snapshot. What the process loads here is in every session's
 *    memory, so sessions don't load SDK code from a cold image (synchronous `require`s
 *    that block the event loop for seconds on the first session after a quiet period).
 *  - "disk": after a test restore. Nothing is kept; the file reads tell AgentCore which
 *    files new sessions read, so it can make them fast.
 *
 * Both run what a session does when it starts (DNS, Secrets Manager, SSM) with throwaway
 * clients and without keeping any value: keys and MCP config are still loaded per session.
 */
import { promises as dns } from "dns";
import { DescribeSecretCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

export const WARMUP_PATH = "/warmup";
export const WARMUP_TYPE_HEADER = "x-amzn-bedrock-agentcore-runtime-warmup-type";

export interface WarmupResult {
  type: string;
  ms: number;
  steps: Record<string, string>;
}

export async function warmUp(
  type: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<WarmupResult> {
  const started = Date.now();
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1";
  const steps: Record<string, string> = {};
  const step = async (name: string, work: () => Promise<unknown>) => {
    const t = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      // The hook's two calls share 120 s; a stuck step must not fail the deployment.
      await Promise.race([
        work(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "Timeout" })), 15_000);
        }),
      ]);
      steps[name] = `ok ${Date.now() - t}ms`;
    } catch (err) {
      // Expected for e.g. a missing MCP parameter: the code path is still exercised.
      steps[name] = `${(err as Error)?.name ?? "error"} ${Date.now() - t}ms`;
    } finally {
      clearTimeout(timer);
    }
  };

  await step("dns", () =>
    Promise.all(
      ["secretsmanager", "ssm", "bedrock-runtime", "monitoring"].map((service) =>
        dns.lookup(`${service}.${region}.amazonaws.com`)
      )
    )
  );

  const secrets = new SecretsManagerClient({ region });
  const ssm = new SSMClient({ region });
  try {
    if (env.APP_SECRET_ARN) {
      // DescribeSecret runs the same client code as GetSecretValue without fetching the value.
      await step("secretsmanager", () =>
        secrets.send(new DescribeSecretCommand({ SecretId: env.APP_SECRET_ARN }))
      );
    }
    await step("ssm", () =>
      ssm.send(new GetParameterCommand({ Name: `/${env.API_NAME || "sonic-chat"}/mcp/config` }))
    );
  } finally {
    // Close the connections so the snapshot holds no sockets to long-gone peers.
    secrets.destroy();
    ssm.destroy();
  }

  return { type, ms: Date.now() - started, steps };
}
