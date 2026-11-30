import * as path from "path";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as agentcore from "aws-cdk-lib/aws-bedrockagentcore";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import { HttpUserPoolAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cognito from "aws-cdk-lib/aws-cognito";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { NagSuppressions } from "cdk-nag";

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

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const API_DIR = path.join(REPO_ROOT, "packages", "api");
const WEB_DIST = path.join(REPO_ROOT, "packages", "web", "dist");

/**
 * Sonic Chat on Amazon Bedrock AgentCore Runtime.
 *
 *  Browser ──https──▶ CloudFront ─┬─ /*        ─▶ S3 (static web app, config.json)
 *                                 └─ /api/*    ─▶ API Gateway (Cognito JWT) ─▶ Lambda (/api/mcp)
 *  Browser ──wss────▶ bedrock-agentcore /runtimes/<arn>/ws (Cognito JWT) ─▶ Socket.IO server
 */
export class SonicAgentCoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: SonicAgentCoreStackProps) {
    super(scope, id, props);
    const fqdn = `${props.apiName}.${props.domainName}`;
    const appUrl = `https://${fqdn}/`;

    // ---- Identity: reuse the existing user pool with a new public (PKCE) client.
    const userPool = cognito.UserPool.fromUserPoolId(this, "UserPool", props.userPoolId);
    const loginDomain = `${props.userPoolDomainPrefix}.auth.${this.region}.amazoncognito.com`;
    const discoveryUrl = `https://cognito-idp.${this.region}.amazonaws.com/${props.userPoolId}/.well-known/openid-configuration`;

    const webClient = new cognito.UserPoolClient(this, "WebClient", {
      userPool,
      userPoolClientName: `${props.apiName}-web`,
      generateSecret: false,
      authFlows: { userSrp: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [appUrl],
        logoutUrls: [appUrl],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(7),
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
    });

    // The pool's domain uses managed login, which needs a style for each client.
    new cognito.CfnManagedLoginBranding(this, "WebClientLoginBranding", {
      userPoolId: props.userPoolId,
      clientId: webClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });

    // ---- Third-party API keys. Created with a placeholder; fill it with scripts/put-app-secret.sh.
    const appSecret = new secretsmanager.Secret(this, "AppSecret", {
      secretName: `/${props.apiName}/app-settings`,
      description: `Third-party API keys for ${props.apiName} (JSON object of environment variables)`,
      generateSecretString: {
        secretStringTemplate: "{}",
        generateStringKey: "_placeholder",
      },
    });
    NagSuppressions.addResourceSuppressions(appSecret, [
      { id: "AwsSolutions-SMG4", reason: "Third-party API keys are rotated with the provider, not by Secrets Manager." },
    ]);

    // Session start-up metrics published by the server (packages/api/src/sessionMetrics.ts).
    const metricsNamespace = `SonicChat/${props.apiName}`;

    const mcpParameterArn = `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/${props.apiName}/mcp/*`;
    const ssmKmsCondition = { StringEquals: { "kms:ViaService": `ssm.${this.region}.amazonaws.com` } };

    // ---- AgentCore Runtime: the existing Socket.IO server, one microVM per conversation.
    const runtime = new agentcore.Runtime(this, "Runtime", {
      runtimeName: props.apiName.replace(/[^A-Za-z0-9]/g, "_"),
      description: `Sonic Chat voice backend (${fqdn})`,
      agentRuntimeArtifact: agentcore.AgentRuntimeArtifact.fromAsset(API_DIR, {
        file: "Dockerfile.agentcore",
        platform: Platform.LINUX_ARM64,
      }),
      protocolConfiguration: agentcore.ProtocolType.HTTP,
      // V2 restores each session from a snapshot taken once the server is healthy:
      // consistent fast starts and consumption-based billing. The server loads
      // per-session data after the restore (see packages/api/src/server.ts).
      platformVersion: agentcore.PlatformVersion.V2,
      // Before the snapshot, load the code a session runs at start (see packages/api/src/warmup.ts),
      // so the first sessions after a quiet period don't read it from a cold image.
      buildHooks: { warmup: agentcore.LifecycleHook.httpPost({ path: "/warmup" }) },
      authorizerConfiguration: agentcore.RuntimeAuthorizerConfiguration.usingJWT(discoveryUrl, [
        webClient.userPoolClientId,
      ]),
      lifecycleConfiguration: {
        // A closed tab frees its microVM soon; short network drops can still reconnect.
        idleRuntimeSessionTimeout: cdk.Duration.minutes(3),
        maxLifetime: cdk.Duration.hours(8),
      },
      environmentVariables: {
        API_NAME: props.apiName,
        APP_SECRET_ARN: appSecret.secretArn,
        LOG_LEVEL: "INFO",
        METRICS_NAMESPACE: metricsNamespace,
      },
    });

    runtime.role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
          "bedrock:InvokeModelWithBidirectionalStream",
        ],
        resources: [`arn:${this.partition}:bedrock:${this.region}::foundation-model/amazon.nova-2-5-sonic`],
      })
    );
    runtime.role.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["ssm:GetParameter", "ssm:GetParameters"], resources: [mcpParameterArn] })
    );
    runtime.role.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["kms:Decrypt"], resources: ["*"], conditions: ssmKmsCondition })
    );
    appSecret.grantRead(runtime.role);
    runtime.role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"], // PutMetricData has no resource type; scoped by namespace below.
        conditions: { StringEquals: { "cloudwatch:namespace": metricsNamespace } },
      })
    );

    // ---- /api/mcp: the existing Express routes in Lambda behind API Gateway with a Cognito authorizer.
    const mcpApiLogs = new logs.LogGroup(this, "McpApiFunctionLogs", {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const mcpApiFunction = new NodejsFunction(this, "McpApiFunction", {
      entry: path.join(API_DIR, "src", "lambda", "mcpApi.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      projectRoot: REPO_ROOT,
      depsLockFilePath: path.join(REPO_ROOT, "pnpm-lock.yaml"),
      bundling: { target: "node22", sourceMap: true },
      logGroup: mcpApiLogs,
      environment: {
        API_NAME: props.apiName,
        PROD: "1",
        NODE_OPTIONS: "--enable-source-maps",
        ...(props.mcpAdminGroup ? { MCP_ADMIN_GROUP: props.mcpAdminGroup } : {}),
      },
    });
    mcpApiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter", "ssm:GetParameters", "ssm:PutParameter", "ssm:DeleteParameter"],
        resources: [mcpParameterArn],
      })
    );
    mcpApiFunction.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["kms:Decrypt", "kms:Encrypt"], resources: ["*"], conditions: ssmKmsCondition })
    );

    const apiAccessLogs = new logs.LogGroup(this, "HttpApiAccessLogs", {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const httpApi = new apigwv2.HttpApi(this, "HttpApi", {
      apiName: `${props.apiName}-api`,
      description: `REST API for ${fqdn}`,
    });
    const defaultStage = httpApi.defaultStage!.node.defaultChild as apigwv2.CfnStage;
    defaultStage.accessLogSettings = {
      destinationArn: apiAccessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: "$context.requestId",
        ip: "$context.identity.sourceIp",
        requestTime: "$context.requestTime",
        method: "$context.httpMethod",
        path: "$context.path",
        status: "$context.status",
        sub: "$context.authorizer.claims.sub",
        error: "$context.authorizer.error",
      }),
    };
    defaultStage.defaultRouteSettings = { throttlingRateLimit: 20, throttlingBurstLimit: 40 };

    const authorizer = new HttpUserPoolAuthorizer("CognitoAuthorizer", userPool, {
      userPoolClients: [webClient],
    });
    const integration = new HttpLambdaIntegration("McpApiIntegration", mcpApiFunction);
    for (const routePath of ["/api/mcp", "/api/mcp/{proxy+}"]) {
      httpApi.addRoutes({ path: routePath, methods: [apigwv2.HttpMethod.ANY], integration, authorizer });
    }

    // ---- Static web app.
    const hostedZone = route53.HostedZone.fromLookup(this, "HostedZone", { domainName: props.domainName });
    const certificate = new acm.Certificate(this, "Certificate", {
      domainName: fqdn,
      validation: acm.CertificateValidation.fromDns(hostedZone),
    });

    const siteBucket = new s3.Bucket(this, "SiteBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    NagSuppressions.addResourceSuppressions(siteBucket, [
      { id: "AwsSolutions-S1", reason: "Holds only the public build of the web app; CloudFront is the only reader." },
    ]);

    const apiCachePolicy = new cloudfront.CachePolicy(this, "ApiCachePolicy", {
      comment: "Never cache API responses; forward the Authorization header",
      minTtl: cdk.Duration.seconds(0),
      defaultTtl: cdk.Duration.seconds(0),
      // CloudFront only forwards headers in the cache key when caching isn't fully disabled.
      maxTtl: cdk.Duration.seconds(1),
      headerBehavior: cloudfront.CacheHeaderBehavior.allowList("Authorization"),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.all(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
    });

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: `Sonic Chat (${fqdn})`,
      domainNames: [fqdn],
      certificate,
      defaultRootObject: "index.html",
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        compress: true,
      },
      additionalBehaviors: {
        "/api/*": {
          origin: new origins.HttpOrigin(`${httpApi.apiId}.execute-api.${this.region}.amazonaws.com`),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: apiCachePolicy,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        },
      },
    });
    NagSuppressions.addResourceSuppressions(distribution, [
      { id: "AwsSolutions-CFR1", reason: "No geo restriction for this sample." },
      { id: "AwsSolutions-CFR2", reason: "WAF is optional for this sample; the API and runtime require Cognito tokens." },
      { id: "AwsSolutions-CFR3", reason: "Access logging is optional for this sample." },
    ]);

    new s3deploy.BucketDeployment(this, "DeployWebApp", {
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ["/*"],
      // Revalidate on every load so new deployments show up immediately.
      cacheControl: [s3deploy.CacheControl.fromString("no-cache")],
      memoryLimit: 512,
      sources: [
        s3deploy.Source.asset(WEB_DIST),
        s3deploy.Source.jsonData("config.json", {
          mode: "agentcore",
          region: this.region,
          runtimeArn: runtime.agentRuntimeArn,
          qualifier: "DEFAULT",
          cognito: { domain: loginDomain, clientId: webClient.userPoolClientId },
        }),
      ],
    });

    new route53.ARecord(this, "AliasA", {
      zone: hostedZone,
      recordName: props.apiName,
      target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
    });
    new route53.AaaaRecord(this, "AliasAAAA", {
      zone: hostedZone,
      recordName: props.apiName,
      target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
    });

    // ---- cdk-nag: findings on CDK-managed helpers and scoped wildcards.
    NagSuppressions.addStackSuppressions(this, [
      { id: "AwsSolutions-IAM4", reason: "CDK-managed helper Lambdas use AWSLambdaBasicExecutionRole." },
      {
        id: "AwsSolutions-IAM5",
        reason:
          "Wildcards are scoped: /<apiName>/mcp/* parameters, KMS only via SSM, AgentCore log groups, and CDK-managed deployment helpers.",
      },
      { id: "AwsSolutions-L1", reason: "CDK-managed helper Lambdas pin their own runtime." },
      { id: "AwsSolutions-APIG4", reason: "All routes use the Cognito JWT authorizer." },
      { id: "AwsSolutions-COG4", reason: "Routes use an HTTP API JWT authorizer backed by the Cognito user pool." },
    ]);

    // ---- Dashboard: time from a client creating a session to a usable connection.
    const ms = (metricName: string, statistic: string, dimensionsMap: Record<string, string> = {}, label?: string) =>
      new cloudwatch.Metric({
        namespace: metricsNamespace,
        metricName,
        statistic,
        dimensionsMap,
        period: cdk.Duration.minutes(5),
        label: label ?? `${metricName} ${statistic}`,
      });
    const clientPhases = ["WebSocketOpenMs", "HandshakeMs", "ConnectMs"];
    const dashboard = new cloudwatch.Dashboard(this, "SessionStartDashboard", {
      dashboardName: `${props.apiName}-session-start`,
      defaultInterval: cdk.Duration.hours(24),
    });
    dashboard.addWidgets(
      new cloudwatch.TextWidget({
        width: 24,
        height: 2,
        markdown:
          "**New session → connection**, measured by the clients from the moment they create a runtime session: " +
          "`WebSocketOpenMs` (HTTP 101, includes the microVM restore), `HandshakeMs` (Engine.IO open), `ConnectMs` (usable). " +
          "Server phases are measured inside the microVM.",
      })
    );
    dashboard.addWidgets(
      ...["web", "ios"].map(
        (client) =>
          new cloudwatch.GraphWidget({
            title: `${client}: new session → connected (ms)`,
            width: 12,
            left: clientPhases.flatMap((m) =>
              ["p50", "p90"].map((stat) => ms(m, stat, { Client: client, Connection: "new" }))
            ),
          })
      )
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: "Server: first connection after restore (ms)",
        width: 12,
        left: ["RestoreToUpgradeMs", "ReadinessGateMs", "SecretsLoadMs", "UpgradeToConnectedMs"].flatMap((m) =>
          ["p50", "p90"].map((stat) => ms(m, stat, { Connection: "first" }))
        ),
      }),
      new cloudwatch.GraphWidget({
        title: "Sessions and reconnects",
        width: 12,
        left: [
          ms("ConnectMs", "SampleCount", { Client: "web", Connection: "new" }, "web new sessions"),
          ms("ConnectMs", "SampleCount", { Client: "ios", Connection: "new" }, "ios new sessions"),
          ms("ConnectMs", "SampleCount", { Client: "web", Connection: "reconnect" }, "web reconnects"),
          ms("ConnectMs", "SampleCount", { Client: "ios", Connection: "reconnect" }, "ios reconnects"),
          ms("McpInitMs", "p90", {}, "MCP init p90 (ms)"),
        ],
      })
    );

    new cdk.CfnOutput(this, "SessionStartDashboardUrl", {
      value: `https://${this.region}.console.aws.amazon.com/cloudwatch/home?region=${this.region}#dashboards/dashboard/${props.apiName}-session-start`,
    });
    new cdk.CfnOutput(this, "AppURL", { value: appUrl });
    new cdk.CfnOutput(this, "RuntimeArn", { value: runtime.agentRuntimeArn });
    new cdk.CfnOutput(this, "WebClientId", { value: webClient.userPoolClientId });
    new cdk.CfnOutput(this, "AppSecretArn", { value: appSecret.secretArn });
    new cdk.CfnOutput(this, "LoginDomain", { value: loginDomain });
  }
}
