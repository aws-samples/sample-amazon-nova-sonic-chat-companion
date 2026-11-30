import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
export interface SonicAgentCoreStackProps extends cdk.StackProps {
    /** Route 53 hosted zone in this account, e.g. "example.com". */
    domainName: string;
    /** Subdomain and resource prefix. The app is served at https://<apiName>.<domainName>. */
    apiName: string;
    /** Existing Cognito user pool, in this stack's region, whose users may sign in. */
    userPoolId: string;
    /** Prefix of the user pool's Cognito managed login domain. */
    userPoolDomainPrefix: string;
    /** Optional Cognito group required to manage MCP tools. Unset: any user of the pool. */
    mcpAdminGroup?: string;
}
/**
 * Sonic Chat on Amazon Bedrock AgentCore Runtime.
 *
 *  Browser ──https──▶ CloudFront ─┬─ /*        ─▶ S3 (static web app, config.json)
 *                                 └─ /api/*    ─▶ API Gateway (Cognito JWT) ─▶ Lambda (/api/mcp)
 *  Browser ──wss────▶ bedrock-agentcore /runtimes/<arn>/ws (Cognito JWT) ─▶ Socket.IO server
 */
export declare class SonicAgentCoreStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props: SonicAgentCoreStackProps);
}
