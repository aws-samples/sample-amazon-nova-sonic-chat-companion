/**
 * Lambda handler serving the unchanged /api/mcp REST routes behind
 * API Gateway (HTTP API). API Gateway's JWT authorizer verifies the caller's
 * Cognito access token before this code runs.
 *
 * Optional action-level authorization: when MCP_ADMIN_GROUP is set, only
 * members of that Cognito group may call the API. When it's unset, every user
 * of the user pool may, which matches the ALB deployment.
 */
import express, { Express, NextFunction, Request, Response } from "express";
import serverless from "serverless-http";
import mcpRoutes from "../routes/mcpRoutes";

type JwtClaims = Record<string, string | string[] | undefined>;

export function groupsFromClaims(claims: JwtClaims | undefined): string[] {
  const raw = claims?.["cognito:groups"];
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  // HTTP API passes array claims as "[a b]".
  return raw.replace(/^\[|\]$/g, "").split(/[\s,]+/).filter(Boolean);
}

export function createMcpApiApp(adminGroup = process.env.MCP_ADMIN_GROUP): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "no-store");
    if (adminGroup) {
      const event = (req as any).apiGateway?.event;
      const claims: JwtClaims | undefined = event?.requestContext?.authorizer?.jwt?.claims;
      if (!groupsFromClaims(claims).includes(adminGroup)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
    }
    next();
  });
  app.use(express.json());
  app.use("/api/mcp", mcpRoutes);
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "Not found" });
  });
  return app;
}

export const handler = serverless(createMcpApiApp(), {
  request(req: any, event: unknown) {
    req.apiGateway = { event };
  },
});
