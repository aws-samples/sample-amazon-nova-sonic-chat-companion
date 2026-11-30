#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { SonicBackendStack } from "../lib/backend-stack";
import { SonicAgentCoreStack } from "../lib/agentcore-stack";
import { AwsSolutionsChecks } from "cdk-nag";

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

console.log(env);

// Regions where Amazon Nova 2.5 Sonic is available
const supportedRegions = ["us-east-1", "us-west-2", "eu-north-1", "ap-northeast-1"];
if (env.region && !supportedRegions.includes(env.region)) {
  throw new Error(
    `Region ${env.region} does not support Amazon Nova 2.5 Sonic. Set AWS_REGION to one of: ${supportedRegions.join(", ")}`
  );
}

const app = new cdk.App();

cdk.Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};

// ECS + Application Load Balancer deployment. The app is hosted at API_NAME.DOMAIN_NAME.
if (process.env.API_NAME) {
  new SonicBackendStack(app, "SonicBackendStack", {
    env: env,
    //DomainName root - this is a route53 hosted domain that is in the same account as this stack
    domainName: required("DOMAIN_NAME"),
    apiName: process.env.API_NAME,
  });
}

// Amazon Bedrock AgentCore Runtime deployment, hosted at AGENTCORE_API_NAME.DOMAIN_NAME.
// It reuses an existing Cognito user pool (for example the ECS stack's) for sign-in.
if (process.env.AGENTCORE_API_NAME) {
  new SonicAgentCoreStack(app, "SonicAgentCoreStack", {
    env: env,
    domainName: required("DOMAIN_NAME"),
    apiName: process.env.AGENTCORE_API_NAME,
    userPoolId: required("COGNITO_USER_POOL_ID"),
    userPoolDomainPrefix: required("COGNITO_DOMAIN_PREFIX"),
    mcpAdminGroup: process.env.MCP_ADMIN_GROUP,
  });
}

if (!process.env.API_NAME && !process.env.AGENTCORE_API_NAME) {
  throw new Error("Set API_NAME (ECS stack) and/or AGENTCORE_API_NAME (AgentCore stack)");
}
