"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SonicAgentCoreStack = void 0;
const path = require("path");
const cdk = require("aws-cdk-lib");
const agentcore = require("aws-cdk-lib/aws-bedrockagentcore");
const acm = require("aws-cdk-lib/aws-certificatemanager");
const apigwv2 = require("aws-cdk-lib/aws-apigatewayv2");
const aws_apigatewayv2_authorizers_1 = require("aws-cdk-lib/aws-apigatewayv2-authorizers");
const aws_apigatewayv2_integrations_1 = require("aws-cdk-lib/aws-apigatewayv2-integrations");
const cloudfront = require("aws-cdk-lib/aws-cloudfront");
const origins = require("aws-cdk-lib/aws-cloudfront-origins");
const cloudwatch = require("aws-cdk-lib/aws-cloudwatch");
const cognito = require("aws-cdk-lib/aws-cognito");
const aws_ecr_assets_1 = require("aws-cdk-lib/aws-ecr-assets");
const iam = require("aws-cdk-lib/aws-iam");
const lambda = require("aws-cdk-lib/aws-lambda");
const aws_lambda_nodejs_1 = require("aws-cdk-lib/aws-lambda-nodejs");
const logs = require("aws-cdk-lib/aws-logs");
const route53 = require("aws-cdk-lib/aws-route53");
const targets = require("aws-cdk-lib/aws-route53-targets");
const s3 = require("aws-cdk-lib/aws-s3");
const s3deploy = require("aws-cdk-lib/aws-s3-deployment");
const secretsmanager = require("aws-cdk-lib/aws-secretsmanager");
const cdk_nag_1 = require("cdk-nag");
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
class SonicAgentCoreStack extends cdk.Stack {
    constructor(scope, id, props) {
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
        cdk_nag_1.NagSuppressions.addResourceSuppressions(appSecret, [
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
                platform: aws_ecr_assets_1.Platform.LINUX_ARM64,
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
        runtime.role.addToPrincipalPolicy(new iam.PolicyStatement({
            actions: [
                "bedrock:InvokeModel",
                "bedrock:InvokeModelWithResponseStream",
                "bedrock:InvokeModelWithBidirectionalStream",
            ],
            resources: [`arn:${this.partition}:bedrock:${this.region}::foundation-model/amazon.nova-2-5-sonic`],
        }));
        runtime.role.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["ssm:GetParameter", "ssm:GetParameters"], resources: [mcpParameterArn] }));
        runtime.role.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["kms:Decrypt"], resources: ["*"], conditions: ssmKmsCondition }));
        appSecret.grantRead(runtime.role);
        runtime.role.addToPrincipalPolicy(new iam.PolicyStatement({
            actions: ["cloudwatch:PutMetricData"],
            resources: ["*"], // PutMetricData has no resource type; scoped by namespace below.
            conditions: { StringEquals: { "cloudwatch:namespace": metricsNamespace } },
        }));
        // ---- /api/mcp: the existing Express routes in Lambda behind API Gateway with a Cognito authorizer.
        const mcpApiLogs = new logs.LogGroup(this, "McpApiFunctionLogs", {
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const mcpApiFunction = new aws_lambda_nodejs_1.NodejsFunction(this, "McpApiFunction", {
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
        mcpApiFunction.addToRolePolicy(new iam.PolicyStatement({
            actions: ["ssm:GetParameter", "ssm:GetParameters", "ssm:PutParameter", "ssm:DeleteParameter"],
            resources: [mcpParameterArn],
        }));
        mcpApiFunction.addToRolePolicy(new iam.PolicyStatement({ actions: ["kms:Decrypt", "kms:Encrypt"], resources: ["*"], conditions: ssmKmsCondition }));
        const apiAccessLogs = new logs.LogGroup(this, "HttpApiAccessLogs", {
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const httpApi = new apigwv2.HttpApi(this, "HttpApi", {
            apiName: `${props.apiName}-api`,
            description: `REST API for ${fqdn}`,
        });
        const defaultStage = httpApi.defaultStage.node.defaultChild;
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
        const authorizer = new aws_apigatewayv2_authorizers_1.HttpUserPoolAuthorizer("CognitoAuthorizer", userPool, {
            userPoolClients: [webClient],
        });
        const integration = new aws_apigatewayv2_integrations_1.HttpLambdaIntegration("McpApiIntegration", mcpApiFunction);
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
        cdk_nag_1.NagSuppressions.addResourceSuppressions(siteBucket, [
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
        cdk_nag_1.NagSuppressions.addResourceSuppressions(distribution, [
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
        cdk_nag_1.NagSuppressions.addStackSuppressions(this, [
            { id: "AwsSolutions-IAM4", reason: "CDK-managed helper Lambdas use AWSLambdaBasicExecutionRole." },
            {
                id: "AwsSolutions-IAM5",
                reason: "Wildcards are scoped: /<apiName>/mcp/* parameters, KMS only via SSM, AgentCore log groups, and CDK-managed deployment helpers.",
            },
            { id: "AwsSolutions-L1", reason: "CDK-managed helper Lambdas pin their own runtime." },
            { id: "AwsSolutions-APIG4", reason: "All routes use the Cognito JWT authorizer." },
            { id: "AwsSolutions-COG4", reason: "Routes use an HTTP API JWT authorizer backed by the Cognito user pool." },
        ]);
        // ---- Dashboard: time from a client creating a session to a usable connection.
        const ms = (metricName, statistic, dimensionsMap = {}, label) => new cloudwatch.Metric({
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
        dashboard.addWidgets(new cloudwatch.TextWidget({
            width: 24,
            height: 2,
            markdown: "**New session → connection**, measured by the clients from the moment they create a runtime session: " +
                "`WebSocketOpenMs` (HTTP 101, includes the microVM restore), `HandshakeMs` (Engine.IO open), `ConnectMs` (usable). " +
                "Server phases are measured inside the microVM.",
        }));
        dashboard.addWidgets(...["web", "ios"].map((client) => new cloudwatch.GraphWidget({
            title: `${client}: new session → connected (ms)`,
            width: 12,
            left: clientPhases.flatMap((m) => ["p50", "p90"].map((stat) => ms(m, stat, { Client: client, Connection: "new" }))),
        })));
        dashboard.addWidgets(new cloudwatch.GraphWidget({
            title: "Server: first connection after restore (ms)",
            width: 12,
            left: ["RestoreToUpgradeMs", "ReadinessGateMs", "SecretsLoadMs", "UpgradeToConnectedMs"].flatMap((m) => ["p50", "p90"].map((stat) => ms(m, stat, { Connection: "first" }))),
        }), new cloudwatch.GraphWidget({
            title: "Sessions and reconnects",
            width: 12,
            left: [
                ms("ConnectMs", "SampleCount", { Client: "web", Connection: "new" }, "web new sessions"),
                ms("ConnectMs", "SampleCount", { Client: "ios", Connection: "new" }, "ios new sessions"),
                ms("ConnectMs", "SampleCount", { Client: "web", Connection: "reconnect" }, "web reconnects"),
                ms("ConnectMs", "SampleCount", { Client: "ios", Connection: "reconnect" }, "ios reconnects"),
                ms("McpInitMs", "p90", {}, "MCP init p90 (ms)"),
            ],
        }));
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
exports.SonicAgentCoreStack = SonicAgentCoreStack;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiYWdlbnRjb3JlLXN0YWNrLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiYWdlbnRjb3JlLXN0YWNrLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7OztBQUFBLDZCQUE2QjtBQUM3QixtQ0FBbUM7QUFFbkMsOERBQThEO0FBQzlELDBEQUEwRDtBQUMxRCx3REFBd0Q7QUFDeEQsMkZBQWtGO0FBQ2xGLDZGQUFrRjtBQUNsRix5REFBeUQ7QUFDekQsOERBQThEO0FBQzlELHlEQUF5RDtBQUN6RCxtREFBbUQ7QUFDbkQsK0RBQXNEO0FBQ3RELDJDQUEyQztBQUMzQyxpREFBaUQ7QUFDakQscUVBQStEO0FBQy9ELDZDQUE2QztBQUM3QyxtREFBbUQ7QUFDbkQsMkRBQTJEO0FBQzNELHlDQUF5QztBQUN6QywwREFBMEQ7QUFDMUQsaUVBQWlFO0FBQ2pFLHFDQUEwQztBQWUxQyxNQUFNLFNBQVMsR0FBRyxJQUFJLENBQUMsSUFBSSxDQUFDLFNBQVMsRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLElBQUksQ0FBQyxDQUFDO0FBQ3pELE1BQU0sT0FBTyxHQUFHLElBQUksQ0FBQyxJQUFJLENBQUMsU0FBUyxFQUFFLFVBQVUsRUFBRSxLQUFLLENBQUMsQ0FBQztBQUN4RCxNQUFNLFFBQVEsR0FBRyxJQUFJLENBQUMsSUFBSSxDQUFDLFNBQVMsRUFBRSxVQUFVLEVBQUUsS0FBSyxFQUFFLE1BQU0sQ0FBQyxDQUFDO0FBRWpFOzs7Ozs7R0FNRztBQUNILE1BQWEsbUJBQW9CLFNBQVEsR0FBRyxDQUFDLEtBQUs7SUFDaEQsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUErQjtRQUN2RSxLQUFLLENBQUMsS0FBSyxFQUFFLEVBQUUsRUFBRSxLQUFLLENBQUMsQ0FBQztRQUN4QixNQUFNLElBQUksR0FBRyxHQUFHLEtBQUssQ0FBQyxPQUFPLElBQUksS0FBSyxDQUFDLFVBQVUsRUFBRSxDQUFDO1FBQ3BELE1BQU0sTUFBTSxHQUFHLFdBQVcsSUFBSSxHQUFHLENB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UyxDQUFDLElBQUksRUFBRSxZQUFZLEVBQUUsRUFBRSxLQUFLLEVBQUUsT0FBTyxDQUFDLGVBQWUsRUFBRSxDQUFDLENBQUM7UUFDMUUsSUFBSSxHQUFHLENBQUMsU0FBUyxDQUFDLElBQUksRUFBRSxhQUFhLEVBQUUsRUFBRSxLQUFLLEVBQUUsU0FBUyxDQUFDLGdCQUFnQixFQUFFLENBQUMsQ0FBQztRQUM5RSxJQUFJLEdBQUcsQ0FBQyxTQUFTLENBQUMsSUFBSSxFQUFFLGNBQWMsRUFBRSxFQUFFLEtBQUssRUFBRSxTQUFTLENBQUMsU0FBUyxFQUFFLENBQUMsQ0FBQztRQUN4RSxJQUFJLEdBQUcsQ0FBQyxTQUFTLENBQUMsSUFBSSxFQUFFLGFBQWEsRUFBRSxFQUFFLEtBQUssRUFBRSxXQUFXLEVBQUUsQ0FBQyxDQUFDO0lBQ2pFLENBQUM7Q0FDRjtBQTdWRCxrREE2VkMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgKiBhcyBwYXRoIGZyb20gXCJwYXRoXCI7XG5pbXBvcnQgKiBhcyBjZGsgZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuaW1wb3J0ICogYXMgYWdlbnRjb3JlIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtYmVkcm9ja2FnZW50Y29yZVwiO1xuaW1wb3J0ICogYXMgYWNtIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY2VydGlmaWNhdGVtYW5hZ2VyXCI7XG5pbXBvcnQgKiBhcyBhcGlnd3YyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtYXBpZ2F0ZXdheXYyXCI7XG5pbXBvcnQgeyBIdHRwVXNlclBvb2xBdXRob3JpemVyIH0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5djItYXV0aG9yaXplcnNcIjtcbmltcG9ydCB7IEh0dHBMYW1iZGFJbnRlZ3JhdGlvbiB9IGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtYXBpZ2F0ZXdheXYyLWludGVncmF0aW9uc1wiO1xuaW1wb3J0ICogYXMgY2xvdWRmcm9udCBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWNsb3VkZnJvbnRcIjtcbmltcG9ydCAqIGFzIG9yaWdpbnMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1jbG91ZGZyb250LW9yaWdpbnNcIjtcbmltcG9ydCAqIGFzIGNsb3Vkd2F0Y2ggZnJvbSBcImF3cy1jZGstbGliL2F3cy1jbG91ZHdhdGNoXCI7XG5pbXBvcnQgKiBhcyBjb2duaXRvIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY29nbml0b1wiO1xuaW1wb3J0IHsgUGxhdGZvcm0gfSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWVjci1hc3NldHNcIjtcbmltcG9ydCAqIGFzIGlhbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0ICogYXMgbGFtYmRhIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbGFtYmRhXCI7XG5pbXBvcnQgeyBOb2RlanNGdW5jdGlvbiB9IGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbGFtYmRhLW5vZGVqc1wiO1xuaW1wb3J0ICogYXMgbG9ncyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWxvZ3NcIjtcbmltcG9ydCAqIGFzIHJvdXRlNTMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1yb3V0ZTUzXCI7XG5pbXBvcnQgKiBhcyB0YXJnZXRzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtcm91dGU1My10YXJnZXRzXCI7XG5pbXBvcnQgKiBhcyBzMyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXMzXCI7XG5pbXBvcnQgKiBhcyBzM2RlcGxveSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXMzLWRlcGxveW1lbnRcIjtcbmltcG9ydCAqIGFzIHNlY3JldHNtYW5hZ2VyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtc2VjcmV0c21hbmFnZXJcIjtcbmltcG9ydCB7IE5hZ1N1cHByZXNzaW9ucyB9IGZyb20gXCJjZGstbmFnXCI7XG5cbmV4cG9ydCBpbnRlcmZhY2UgU29uaWNBZ2VudENvcmVTdGFja1Byb3BzIGV4dGVuZHMgY2RrLlN0YWNrUHJvcHMge1xuICAvKiogUm91dGUgNTMgaG9zdGVkIHpvbmUgaW4gdGhpcyBhY2NvdW50LCBlLmcuIFwiZXhhbXBsZS5jb21cIi4gKi9cbiAgZG9tYWluTmFtZTogc3RyaW5nO1xuICAvKiogU3ViZG9tYWluIGFuZCByZXNvdXJjZSBwcmVmaXguIFRoZSBhcHAgaXMgc2VydmVkIGF0IGh0dHBzOi8vPGFwaU5hbWU+Ljxkb21haW5OYW1lPi4gKi9cbiAgYXBpTmFtZTogc3RyaW5nO1xuICAvKiogRXhpc3RpbmcgQ29nbml0byB1c2VyIHBvb2wsIGluIHRoaXMgc3RhY2sncyByZWdpb24sIHdob3NlIHVzZXJzIG1heSBzaWduIGluLiAqL1xuICB1c2VyUG9vbElkOiBzdHJpbmc7XG4gIC8qKiBQcmVmaXggb2YgdGhlIHVzZXIgcG9vbCdzIENvZ25pdG8gbWFuYWdlZCBsb2dpbiBkb21haW4uICovXG4gIHVzZXJQb29sRG9tYWluUHJlZml4OiBzdHJpbmc7XG4gIC8qKiBPcHRpb25hbCBDb2duaXRvIGdyb3VwIHJlcXVpcmVkIHRvIG1hbmFnZSBNQ1AgdG9vbHMuIFVuc2V0OiBhbnkgdXNlciBvZiB0aGUgcG9vbC4gKi9cbiAgbWNwQWRtaW5Hcm91cD86IHN0cmluZztcbn1cblxuY29uc3QgUkVQT19ST09UID0gcGF0aC5qb2luKF9fZGlybmFtZSwgXCIuLlwiLCBcIi4uXCIsIFwiLi5cIik7XG5jb25zdCBBUElfRElSID0gcGF0aC5qb2luKFJFUE9fUk9PVCwgXCJwYWNrYWdlc1wiLCBcImFwaVwiKTtcbmNvbnN0IFdFQl9ESVNUID0gcGF0aC5qb2luKFJFUE9fUk9PVCwgXCJwYWNrYWdlc1wiLCBcIndlYlwiLCBcImRpc3RcIik7XG5cbi8qKlxuICogU29uaWMgQ2hhdCBvbiBBbWF6b24gQmVkcm9jayBBZ2VudENvcmUgUnVudGltZS5cbiAqXG4gKiAgQnJvd3NlciDilIDilIBodHRwc+KUgOKUgOKWtiBDbG91ZEZyb250IOKUgOKUrOKUgCAvKiAgICAgICAg4pSA4pa2IFMzIChzdGF0aWMgd2ViIGFwcCwgY29uZmlnLmpzb24pXG4gKiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIOKUlOKUgCAvYXBpLyogICAg4pSA4pa2IEFQSSBHYXRld2F5IChDb2duaXRvIEpXVCkg4pSA4pa2IExhbWJkYSAoL2FwaS9tY3ApXG4gKiAgQnJvd3NlciDilIDilIB3c3PilIDilIDilIDilIDilrYgYmVkcm9jay1hZ2VudGNvcmUgL3J1bnRpbWVzLzxhcm4+L3dzIChDb2duaXRvIEpXVCkg4pSA4pa2IFNvY2tldC5JTyBzZXJ2ZXJcbiAqL1xuZXhwb3J0IGNsYXNzIFNvbmljQWdlbnRDb3JlU3RhY2sgZXh0ZW5kcyBjZGsuU3RhY2sge1xuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogU29uaWNBZ2VudENvcmVTdGFja1Byb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkLCBwcm9wcyk7XG4gICAgY29uc3QgZnFkbiA9IGAke3Byb3BzLmFwaU5hbWV9LiR7cHJvcHMuZG9tYWluTmFtZX1gO1xuICAgIGNvbnN0IGFwcFVybCA9IGBodHRwczovLyR7ZnFkbn0vYDtcblxuICAgIC8vIC0tLS0gSWRlbnRpdHk6IHJldXNlIHRoZSBleGlzdGluZyB1c2VyIHBvb2wgd2l0aCBhIG5ldyBwdWJsaWMgKFBLQ0UpIGNsaWVudC5cbiAgICBjb25zdCB1c2VyUG9vbCA9IGNvZ25pdG8uVXNlclBvb2wuZnJvbVVzZXJQb29sSWQodGhpcywgXCJVc2VyUG9vbFwiLCBwcm9wcy51c2VyUG9vbElkKTtcbiAgICBjb25zdCBsb2dpbkRvbWFpbiA9IGAke3Byb3BzLnVzZXJQb29sRG9tYWluUHJlZml4fS5hdXRoLiR7dGhpcy5yZWdpb259LmFtYXpvbmNvZ25pdG8uY29tYDtcbiAgICBjb25zdCBkaXNjb3ZlcnlVcmwgPSBgaHR0cHM6Ly9jb2duaXRvLWlkcC4ke3RoaXMucmVnaW9ufS5hbWF6b25hd3MuY29tLyR7cHJvcHMudXNlclBvb2xJZH0vLndlbGwta25vd24vb3BlbmlkLWNvbmZpZ3VyYXRpb25gO1xuXG4gICAgY29uc3Qgd2ViQ2xpZW50ID0gbmV3IGNvZ25pdG8uVXNlclBvb2xDbGllbnQodGhpcywgXCJXZWJDbGllbnRcIiwge1xuICAgICAgdXNlclBvb2wsXG4gICAgICB1c2VyUG9vbENsaWVudE5hbWU6IGAke3Byb3BzLmFwaU5hbWV9LXdlYmAsXG4gICAgICBnZW5lcmF0ZVNlY3JldDogZmFsc2UsXG4gICAgICBhdXRoRmxvd3M6IHsgdXNlclNycDogdHJ1ZSB9LFxuICAgICAgb0F1dGg6IHtcbiAgICAgICAgZmxvd3M6IHsgYXV0aG9yaXphdGlvbkNvZGVHcmFudDogdHJ1ZSB9LFxuICAgICAgICBzY29wZXM6IFtjb2duaXRvLk9BdXRoU2NvcGUuT1BFTklELCBjb2duaXRvLk9BdXRoU2NvcGUuRU1BSUwsIGNvZ25pdG8uT0F1dGhTY29wZS5QUk9GSUxFXSxcbiAgICAgICAgY2FsbGJhY2tVcmxzOiBbYXBwVXJsXSxcbiAgICAgICAgbG9nb3V0VXJsczogW2FwcFVybF0sXG4gICAgICB9LFxuICAgICAgc3VwcG9ydGVkSWRlbnRpdHlQcm92aWRlcnM6IFtjb2duaXRvLlVzZXJQb29sQ2xpZW50SWRlbnRpdHlQcm92aWRlci5DT0dOSVRPXSxcbiAgICAgIGFjY2Vzc1Rva2VuVmFsaWRpdHk6IGNkay5EdXJhdGlvbi5ob3VycygxKSxcbiAgICAgIGlkVG9rZW5WYWxpZGl0eTogY2RrLkR1cmF0aW9uLmhvdXJzKDEpLFxuICAgICAgcmVmcmVzaFRva2VuVmFsaWRpdHk6IGNkay5EdXJhdGlvbi5kYXlzKDcpLFxuICAgICAgcHJldmVudFVzZXJFeGlzdGVuY2VFcnJvcnM6IHRydWUsXG4gICAgICBlbmFibGVUb2tlblJldm9jYXRpb246IHRydWUsXG4gICAgfSk7XG5cbiAgICAvLyBUaGUgcG9vbCdzIGRvbWFpbiB1c2VzIG1hbmFnZWQgbG9naW4sIHdoaWNoIG5lZWRzIGEgc3R5bGUgZm9yIGVhY2ggY2xpZW50LlxuICAgIG5ldyBjb2duaXRvLkNmbk1hbmFnZWRMb2dpbkJyYW5kaW5nKHRoaXMsIFwiV2ViQ2xpZW50TG9naW5CcmFuZGluZ1wiLCB7XG4gICAgICB1c2VyUG9vbElkOiBwcm9wcy51c2VyUG9vbElkLFxuICAgICAgY2xpZW50SWQ6IHdlYkNsaWVudC51c2VyUG9vbENsaWVudElkLFxuICAgICAgdXNlQ29nbml0b1Byb3ZpZGVkVmFsdWVzOiB0cnVlLFxuICAgIH0pO1xuXG4gICAgLy8gLS0tLSBUaGlyZC1wYXJ0eSBBUEkga2V5cy4gQ3JlYXRlZCB3aXRoIGEgcGxhY2Vob2xkZXI7IGZpbGwgaXQgd2l0aCBzY3JpcHRzL3B1dC1hcHAtc2VjcmV0LnNoLlxuICAgIGNvbnN0IGFwcFNlY3JldCA9IG5ldyBzZWNyZXRzbWFuYWdlci5TZWNyZXQodGhpcywgXCJBcHBTZWNyZXRcIiwge1xuICAgICAgc2VjcmV0TmFtZTogYC8ke3Byb3BzLmFwaU5hbWV9L2FwcC1zZXR0aW5nc2AsXG4gICAgICBkZXNjcmlwdGlvbjogYFRoaXJkLXBhcnR5IEFQSSBrZXlzIGZvciAke3Byb3BzLmFwaU5hbWV9IChKU09OIG9iamVjdCBvZiBlbnZpcm9ubWVudCB2YXJpYWJsZXMpYCxcbiAgICAgIGdlbmVyYXRlU2VjcmV0U3RyaW5nOiB7XG4gICAgICAgIHNlY3JldFN0cmluZ1RlbXBsYXRlOiBcInt9XCIsXG4gICAgICAgIGdlbmVyYXRlU3RyaW5nS2V5OiBcIl9wbGFjZWhvbGRlclwiLFxuICAgICAgfSxcbiAgICB9KTtcbiAgICBOYWdTdXBwcmVzc2lvbnMuYWRkUmVzb3VyY2VTdXBwcmVzc2lvbnMoYXBwU2VjcmV0LCBbXG4gICAgICB7IGlkOiBcIkF3c1NvbHV0aW9ucy1TTUc0XCIsIHJlYXNvbjogXCJUaGlyZC1wYXJ0eSBBUEkga2V5cyBhcmUgcm90YXRlZCB3aXRoIHRoZSBwcm92aWRlciwgbm90IGJ5IFNlY3JldHMgTWFuYWdlci5cIiB9LFxuICAgIF0pO1xuXG4gICAgLy8gU2Vzc2lvbiBzdGFydC11cCBtZXRyaWNzIHB1Ymxpc2hlZCBieSB0aGUgc2VydmVyIChwYWNrYWdlcy9hcGkvc3JjL3Nlc3Npb25NZXRyaWNzLnRzKS5cbiAgICBjb25zdCBtZXRyaWNzTmFtZXNwYWNlID0gYFNvbmljQ2hhdC8ke3Byb3BzLmFwaU5hbWV9YDtcblxuICAgIGNvbnN0IG1jcFBhcmFtZXRlckFybiA9IGBhcm46JHt0aGlzLnBhcnRpdGlvbn06c3NtOiR7dGhpcy5yZWdpb259OiR7dGhpcy5hY2NvdW50fTpwYXJhbWV0ZXIvJHtwcm9wcy5hcGlOYW1lfS9tY3AvKmA7XG4gICAgY29uc3Qgc3NtS21zQ29uZGl0aW9uID0geyBTdHJpbmdFcXVhbHM6IHsgXCJrbXM6VmlhU2VydmljZVwiOiBgc3NtLiR7dGhpcy5yZWdpb259LmFtYXpvbmF3cy5jb21gIH0gfTtcblxuICAgIC8vIC0tLS0gQWdlbnRDb3JlIFJ1bnRpbWU6IHRoZSBleGlzdGluZyBTb2NrZXQuSU8gc2VydmVyLCBvbmUgbWljcm9WTSBwZXIgY29udmVyc2F0aW9uLlxuICAgIGNvbnN0IHJ1bnRpbWUgPSBuZXcgYWdlbnRjb3JlLlJ1bnRpbWUodGhpcywgXCJSdW50aW1lXCIsIHtcbiAgICAgIHJ1bnRpbWVOYW1lOiBwcm9wcy5hcGlOYW1lLnJlcGxhY2UoL1teQS1aYS16MC05XS9nLCBcIl9cIiksXG4gICAgICBkZXNjcmlwdGlvbjogYFNvbmljIENoYXQgdm9pY2UgYmFja2VuZCAoJHtmcWRufSlgLFxuICAgICAgYWdlbnRSdW50aW1lQXJ0aWZhY3Q6IGFnZW50Y29yZS5BZ2VudFJ1bnRpbWVBcnRpZmFjdC5mcm9tQXNzZXQoQVBJX0RJUiwge1xuICAgICAgICBmaWxlOiBcIkRvY2tlcmZpbGUuYWdlbnRjb3JlXCIsXG4gICAgICAgIHBsYXRmb3JtOiBQbGF0Zm9ybS5MSU5VWF9BUk02NCxcbiAgICAgIH0pLFxuICAgICAgcHJvdG9jb2xDb25maWd1cmF0aW9uOiBhZ2VudGNvcmUuUHJvdG9jb2xUeXBlLkhUVFAsXG4gICAgICAvLyBWMiByZXN0b3JlcyBlYWNoIHNlc3Npb24gZnJvbSBhIHNuYXBzaG90IHRha2VuIG9uY2UgdGhlIHNlcnZlciBpcyBoZWFsdGh5OlxuICAgICAgLy8gY29uc2lzdGVudCBmYXN0IHN0YXJ0cyBhbmQgY29uc3VtcHRpb24tYmFzZWQgYmlsbGluZy4gVGhlIHNlcnZlciBsb2Fkc1xuICAgICAgLy8gcGVyLXNlc3Npb24gZGF0YSBhZnRlciB0aGUgcmVzdG9yZSAoc2VlIHBhY2thZ2VzL2FwaS9zcmMvc2VydmVyLnRzKS5cbiAgICAgIHBsYXRmb3JtVmVyc2lvbjogYWdlbnRjb3JlLlBsYXRmb3JtVmVyc2lvbi5WMixcbiAgICAgIC8vIEJlZm9yZSB0aGUgc25hcHNob3QsIGxvYWQgdGhlIGNvZGUgYSBzZXNzaW9uIHJ1bnMgYXQgc3RhcnQgKHNlZSBwYWNrYWdlcy9hcGkvc3JjL3dhcm11cC50cyksXG4gICAgICAvLyBzbyB0aGUgZmlyc3Qgc2Vzc2lvbnMgYWZ0ZXIgYSBxdWlldCBwZXJpb2QgZG9uJ3QgcmVhZCBpdCBmcm9tIGEgY29sZCBpbWFnZS5cbiAgICAgIGJ1aWxkSG9va3M6IHsgd2FybXVwOiBhZ2VudGNvcmUuTGlmZWN5Y2xlSG9vay5odHRwUG9zdCh7IHBhdGg6IFwiL3dhcm11cFwiIH0pIH0sXG4gICAgICBhdXRob3JpemVyQ29uZmlndXJhdGlvbjogYWdlbnRjb3JlLlJ1bnRpbWVBdXRob3JpemVyQ29uZmlndXJhdGlvbi51c2luZ0pXVChkaXNjb3ZlcnlVcmwsIFtcbiAgICAgICAgd2ViQ2xpZW50LnVzZXJQb29sQ2xpZW50SWQsXG4gICAgICBdKSxcbiAgICAgIGxpZmVjeWNsZUNvbmZpZ3VyYXRpb246IHtcbiAgICAgICAgLy8gQSBjbG9zZWQgdGFiIGZyZWVzIGl0cyBtaWNyb1ZNIHNvb247IHNob3J0IG5ldHdvcmsgZHJvcHMgY2FuIHN0aWxsIHJlY29ubmVjdC5cbiAgICAgICAgaWRsZVJ1bnRpbWVTZXNzaW9uVGltZW91dDogY2RrLkR1cmF0aW9uLm1pbnV0ZXMoMyksXG4gICAgICAgIG1heExpZmV0aW1lOiBjZGsuRHVyYXRpb24uaG91cnMoOCksXG4gICAgICB9LFxuICAgICAgZW52aXJvbm1lbnRWYXJpYWJsZXM6IHtcbiAgICAgICAgQVBJX05BTUU6IHByb3BzLmFwaU5hbWUsXG4gICAgICAgIEFQUF9TRUNSRVRfQVJOOiBhcHBTZWNyZXQuc2VjcmV0QXJuLFxuICAgICAgICBMT0dfTEVWRUw6IFwiSU5GT1wiLFxuICAgICAgICBNRVRSSUNTX05BTUVTUEFDRTogbWV0cmljc05hbWVzcGFjZSxcbiAgICAgIH0sXG4gICAgfSk7XG5cbiAgICBydW50aW1lLnJvbGUuYWRkVG9QcmluY2lwYWxQb2xpY3koXG4gICAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgIGFjdGlvbnM6IFtcbiAgICAgICAgICBcImJlZHJvY2s6SW52b2tlTW9kZWxcIixcbiAgICAgICAgICBcImJlZHJvY2s6SW52b2tlTW9kZWxXaXRoUmVzcG9uc2VTdHJlYW1cIixcbiAgICAgICAgICBcImJlZHJvY2s6SW52b2tlTW9kZWxXaXRoQmlkaXJlY3Rpb25hbFN0cmVhbVwiLFxuICAgICAgICBdLFxuICAgICAgICByZXNvdXJjZXM6IFtgYXJuOiR7dGhpcy5wYXJ0aXRpb259OmJlZHJvY2s6JHt0aGlzLnJlZ2lvbn06OmZvdW5kYXRpb24tbW9kZWwvYW1hem9uLm5vdmEtMi01LXNvbmljYF0sXG4gICAgICB9KVxuICAgICk7XG4gICAgcnVudGltZS5yb2xlLmFkZFRvUHJpbmNpcGFsUG9saWN5KFxuICAgICAgbmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoeyBhY3Rpb25zOiBbXCJzc206R2V0UGFyYW1ldGVyXCIsIFwic3NtOkdldFBhcmFtZXRlcnNcIl0sIHJlc291cmNlczogW21jcFBhcmFtZXRlckFybl0gfSlcbiAgICApO1xuICAgIHJ1bnRpbWUucm9sZS5hZGRUb1ByaW5jaXBhbFBvbGljeShcbiAgICAgIG5ldyBpYW0uUG9saWN5U3RhdGVtZW50KHsgYWN0aW9uczogW1wia21zOkRlY3J5cHRcIl0sIHJlc291cmNlczogW1wiKlwiXSwgY29uZGl0aW9uczogc3NtS21zQ29uZGl0aW9uIH0pXG4gICAgKTtcbiAgICBhcHBTZWNyZXQuZ3JhbnRSZWFkKHJ1bnRpbWUucm9sZSk7XG4gICAgcnVudGltZS5yb2xlLmFkZFRvUHJpbmNpcGFsUG9saWN5KFxuICAgICAgbmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICBhY3Rpb25zOiBbXCJjbG91ZHdhdGNoOlB1dE1ldHJpY0RhdGFcIl0sXG4gICAgICAgIHJlc291cmNlczogW1wiKlwiXSwgLy8gUHV0TWV0cmljRGF0YSBoYXMgbm8gcmVzb3VyY2UgdHlwZTsgc2NvcGVkIGJ5IG5hbWVzcGFjZSBiZWxvdy5cbiAgICAgICAgY29uZGl0aW9uczogeyBTdHJpbmdFcXVhbHM6IHsgXCJjbG91ZHdhdGNoOm5hbWVzcGFjZVwiOiBtZXRyaWNzTmFtZXNwYWNlIH0gfSxcbiAgICAgIH0pXG4gICAgKTtcblxuICAgIC8vIC0tLS0gL2FwaS9tY3A6IHRoZSBleGlzdGluZyBFeHByZXNzIHJvdXRlcyBpbiBMYW1iZGEgYmVoaW5kIEFQSSBHYXRld2F5IHdpdGggYSBDb2duaXRvIGF1dGhvcml6ZXIuXG4gICAgY29uc3QgbWNwQXBpTG9ncyA9IG5ldyBsb2dzLkxvZ0dyb3VwKHRoaXMsIFwiTWNwQXBpRnVuY3Rpb25Mb2dzXCIsIHtcbiAgICAgIHJldGVudGlvbjogbG9ncy5SZXRlbnRpb25EYXlzLk9ORV9NT05USCxcbiAgICAgIHJlbW92YWxQb2xpY3k6IGNkay5SZW1vdmFsUG9saWN5LkRFU1RST1ksXG4gICAgfSk7XG4gICAgY29uc3QgbWNwQXBpRnVuY3Rpb24gPSBuZXcgTm9kZWpzRnVuY3Rpb24odGhpcywgXCJNY3BBcGlGdW5jdGlvblwiLCB7XG4gICAgICBlbnRyeTogcGF0aC5qb2luKEFQSV9ESVIsIFwic3JjXCIsIFwibGFtYmRhXCIsIFwibWNwQXBpLnRzXCIpLFxuICAgICAgaGFuZGxlcjogXCJoYW5kbGVyXCIsXG4gICAgICBydW50aW1lOiBsYW1iZGEuUnVudGltZS5OT0RFSlNfMjJfWCxcbiAgICAgIGFyY2hpdGVjdHVyZTogbGFtYmRhLkFyY2hpdGVjdHVyZS5BUk1fNjQsXG4gICAgICBtZW1vcnlTaXplOiA1MTIsXG4gICAgICB0aW1lb3V0OiBjZGsuRHVyYXRpb24uc2Vjb25kcygzMCksXG4gICAgICBwcm9qZWN0Um9vdDogUkVQT19ST09ULFxuICAgICAgZGVwc0xvY2tGaWxlUGF0aDogcGF0aC5qb2luKFJFUE9fUk9PVCwgXCJwbnBtLWxvY2sueWFtbFwiKSxcbiAgICAgIGJ1bmRsaW5nOiB7IHRhcmdldDogXCJub2RlMjJcIiwgc291cmNlTWFwOiB0cnVlIH0sXG4gICAgICBsb2dHcm91cDogbWNwQXBpTG9ncyxcbiAgICAgIGVudmlyb25tZW50OiB7XG4gICAgICAgIEFQSV9OQU1FOiBwcm9wcy5hcGlOYW1lLFxuICAgICAgICBQUk9EOiBcIjFcIixcbiAgICAgICAgTk9ERV9PUFRJT05TOiBcIi0tZW5hYmxlLXNvdXJjZS1tYXBzXCIsXG4gICAgICAgIC4uLihwcm9wcy5tY3BBZG1pbkdyb3VwID8geyBNQ1BfQURNSU5fR1JPVVA6IHByb3BzLm1jcEFkbWluR3JvdXAgfSA6IHt9KSxcbiAgICAgIH0sXG4gICAgfSk7XG4gICAgbWNwQXBpRnVuY3Rpb24uYWRkVG9Sb2xlUG9saWN5KFxuICAgICAgbmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICBhY3Rpb25zOiBbXCJzc206R2V0UGFyYW1ldGVyXCIsIFwic3NtOkdldFBhcmFtZXRlcnNcIiwgXCJzc206UHV0UGFyYW1ldGVyXCIsIFwic3NtOkRlbGV0ZVBhcmFtZXRlclwiXSxcbiAgICAgICAgcmVzb3VyY2VzOiBbbWNwUGFyYW1ldGVyQXJuXSxcbiAgICAgIH0pXG4gICAgKTtcbiAgICBtY3BBcGlGdW5jdGlvbi5hZGRUb1JvbGVQb2xpY3koXG4gICAgICBuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7IGFjdGlvbnM6IFtcImttczpEZWNyeXB0XCIsIFwia21zOkVuY3J5cHRcIl0sIHJlc291cmNlczogW1wiKlwiXSwgY29uZGl0aW9uczogc3NtS21zQ29uZGl0aW9uIH0pXG4gICAgKTtcblxuICAgIGNvbnN0IGFwaUFjY2Vzc0xvZ3MgPSBuZXcgbG9ncy5Mb2dHcm91cCh0aGlzLCBcIkh0dHBBcGlBY2Nlc3NMb2dzXCIsIHtcbiAgICAgIHJldGVudGlvbjogbG9ncy5SZXRlbnRpb25EYXlzLk9ORV9NT05USCxcbiAgICAgIHJlbW92YWxQb2xpY3k6IGNkay5SZW1vdmFsUG9saWN5LkRFU1RST1ksXG4gICAgfSk7XG4gICAgY29uc3QgaHR0cEFwaSA9IG5ldyBhcGlnd3YyLkh0dHBBcGkodGhpcywgXCJIdHRwQXBpXCIsIHtcbiAgICAgIGFwaU5hbWU6IGAke3Byb3BzLmFwaU5hbWV9LWFwaWAsXG4gICAgICBkZXNjcmlwdGlvbjogYFJFU1QgQVBJIGZvciAke2ZxZG59YCxcbiAgICB9KTtcbiAgICBjb25zdCBkZWZhdWx0U3RhZ2UgPSBodHRwQXBpLmRlZmF1bHRTdGFnZSEubm9kZS5kZWZhdWx0Q2hpbGQgYXMgYXBpZ3d2Mi5DZm5TdGFnZTtcbiAgICBkZWZhdWx0U3RhZ2UuYWNjZXNzTG9nU2V0dGluZ3MgPSB7XG4gICAgICBkZXN0aW5hdGlvbkFybjogYXBpQWNjZXNzTG9ncy5sb2dHcm91cEFybixcbiAgICAgIGZvcm1hdDogSlNPTi5zdHJpbmdpZnkoe1xuICAgICAgICByZXF1ZXN0SWQ6IFwiJGNvbnRleHQucmVxdWVzdElkXCIsXG4gICAgICAgIGlwOiBcIiRjb250ZXh0LmlkZW50aXR5LnNvdXJjZUlwXCIsXG4gICAgICAgIHJlcXVlc3RUaW1lOiBcIiRjb250ZXh0LnJlcXVlc3RUaW1lXCIsXG4gICAgICAgIG1ldGhvZDogXCIkY29udGV4dC5odHRwTWV0aG9kXCIsXG4gICAgICAgIHBhdGg6IFwiJGNvbnRleHQucGF0aFwiLFxuICAgICAgICBzdGF0dXM6IFwiJGNvbnRleHQuc3RhdHVzXCIsXG4gICAgICAgIHN1YjogXCIkY29udGV4dC5hdXRob3JpemVyLmNsYWltcy5zdWJcIixcbiAgICAgICAgZXJyb3I6IFwiJGNvbnRleHQuYXV0aG9yaXplci5lcnJvclwiLFxuICAgICAgfSksXG4gICAgfTtcbiAgICBkZWZhdWx0U3RhZ2UuZGVmYXVsdFJvdXRlU2V0dGluZ3MgPSB7IHRocm90dGxpbmdSYXRlTGltaXQ6IDIwLCB0aHJvdHRsaW5nQnVyc3RMaW1pdDogNDAgfTtcblxuICAgIGNvbnN0IGF1dGhvcml6ZXIgPSBuZXcgSHR0cFVzZXJQb29sQXV0aG9yaXplcihcIkNvZ25pdG9BdXRob3JpemVyXCIsIHVzZXJQb29sLCB7XG4gICAgICB1c2VyUG9vbENsaWVudHM6IFt3ZWJDbGllbnRdLFxuICAgIH0pO1xuICAgIGNvbnN0IGludGVncmF0aW9uID0gbmV3IEh0dHBMYW1iZGFJbnRlZ3JhdGlvbihcIk1jcEFwaUludGVncmF0aW9uXCIsIG1jcEFwaUZ1bmN0aW9uKTtcbiAgICBmb3IgKGNvbnN0IHJvdXRlUGF0aCBvZiBbXCIvYXBpL21jcFwiLCBcIi9hcGkvbWNwL3twcm94eSt9XCJdKSB7XG4gICAgICBodHRwQXBpLmFkZFJvdXRlcyh7IHBhdGg6IHJvdXRlUGF0aCwgbWV0aG9kczogW2FwaWd3djIuSHR0cE1ldGhvZC5BTlldLCBpbnRlZ3JhdGlvbiwgYXV0aG9yaXplciB9KTtcbiAgICB9XG5cbiAgICAvLyAtLS0tIFN0YXRpYyB3ZWIgYXBwLlxuICAgIGNvbnN0IGhvc3RlZFpvbmUgPSByb3V0ZTUzLkhvc3RlZFpvbmUuZnJvbUxvb2t1cCh0aGlzLCBcIkhvc3RlZFpvbmVcIiwgeyBkb21haW5OYW1lOiBwcm9wcy5kb21haW5OYW1lIH0pO1xuICAgIGNvbnN0IGNlcnRpZmljYXRlID0gbmV3IGFjbS5DZXJ0aWZpY2F0ZSh0aGlzLCBcIkNlcnRpZmljYXRlXCIsIHtcbiAgICAgIGRvbWFpbk5hbWU6IGZxZG4sXG4gICAgICB2YWxpZGF0aW9uOiBhY20uQ2VydGlmaWNhdGVWYWxpZGF0aW9uLmZyb21EbnMoaG9zdGVkWm9uZSksXG4gICAgfSk7XG5cbiAgICBjb25zdCBzaXRlQnVja2V0ID0gbmV3IHMzLkJ1Y2tldCh0aGlzLCBcIlNpdGVCdWNrZXRcIiwge1xuICAgICAgYmxvY2tQdWJsaWNBY2Nlc3M6IHMzLkJsb2NrUHVibGljQWNjZXNzLkJMT0NLX0FMTCxcbiAgICAgIGVuY3J5cHRpb246IHMzLkJ1Y2tldEVuY3J5cHRpb24uUzNfTUFOQUdFRCxcbiAgICAgIGVuZm9yY2VTU0w6IHRydWUsXG4gICAgICByZW1vdmFsUG9saWN5OiBjZGsuUmVtb3ZhbFBvbGljeS5ERVNUUk9ZLFxuICAgICAgYXV0b0RlbGV0ZU9iamVjdHM6IHRydWUsXG4gICAgfSk7XG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zKHNpdGVCdWNrZXQsIFtcbiAgICAgIHsgaWQ6IFwiQXdzU29sdXRpb25zLVMxXCIsIHJlYXNvbjogXCJIb2xkcyBvbmx5IHRoZSBwdWJsaWMgYnVpbGQgb2YgdGhlIHdlYiBhcHA7IENsb3VkRnJvbnQgaXMgdGhlIG9ubHkgcmVhZGVyLlwiIH0sXG4gICAgXSk7XG5cbiAgICBjb25zdCBhcGlDYWNoZVBvbGljeSA9IG5ldyBjbG91ZGZyb250LkNhY2hlUG9saWN5KHRoaXMsIFwiQXBpQ2FjaGVQb2xpY3lcIiwge1xuICAgICAgY29tbWVudDogXCJOZXZlciBjYWNoZSBBUEkgcmVzcG9uc2VzOyBmb3J3YXJkIHRoZSBBdXRob3JpemF0aW9uIGhlYWRlclwiLFxuICAgICAgbWluVHRsOiBjZGsuRHVyYXRpb24uc2Vjb25kcygwKSxcbiAgICAgIGRlZmF1bHRUdGw6IGNkay5EdXJhdGlvbi5zZWNvbmRzKDApLFxuICAgICAgLy8gQ2xvdWRGcm9udCBvbmx5IGZvcndhcmRzIGhlYWRlcnMgaW4gdGhlIGNhY2hlIGtleSB3aGVuIGNhY2hpbmcgaXNuJ3QgZnVsbHkgZGlzYWJsZWQuXG4gICAgICBtYXhUdGw6IGNkay5EdXJhdGlvbi5zZWNvbmRzKDEpLFxuICAgICAgaGVhZGVyQmVoYXZpb3I6IGNsb3VkZnJvbnQuQ2FjaGVIZWFkZXJCZWhhdmlvci5hbGxvd0xpc3QoXCJBdXRob3JpemF0aW9uXCIpLFxuICAgICAgcXVlcnlTdHJpbmdCZWhhdmlvcjogY2xvdWRmcm9udC5DYWNoZVF1ZXJ5U3RyaW5nQmVoYXZpb3IuYWxsKCksXG4gICAgICBjb29raWVCZWhhdmlvcjogY2xvdWRmcm9udC5DYWNoZUNvb2tpZUJlaGF2aW9yLm5vbmUoKSxcbiAgICB9KTtcblxuICAgIGNvbnN0IGRpc3RyaWJ1dGlvbiA9IG5ldyBjbG91ZGZyb250LkRpc3RyaWJ1dGlvbih0aGlzLCBcIkRpc3RyaWJ1dGlvblwiLCB7XG4gICAgICBjb21tZW50OiBgU29uaWMgQ2hhdCAoJHtmcWRufSlgLFxuICAgICAgZG9tYWluTmFtZXM6IFtmcWRuXSxcbiAgICAgIGNlcnRpZmljYXRlLFxuICAgICAgZGVmYXVsdFJvb3RPYmplY3Q6IFwiaW5kZXguaHRtbFwiLFxuICAgICAgbWluaW11bVByb3RvY29sVmVyc2lvbjogY2xvdWRmcm9udC5TZWN1cml0eVBvbGljeVByb3RvY29sLlRMU19WMV8yXzIwMjEsXG4gICAgICBodHRwVmVyc2lvbjogY2xvdWRmcm9udC5IdHRwVmVyc2lvbi5IVFRQMl9BTkRfMyxcbiAgICAgIHByaWNlQ2xhc3M6IGNsb3VkZnJvbnQuUHJpY2VDbGFzcy5QUklDRV9DTEFTU18xMDAsXG4gICAgICBkZWZhdWx0QmVoYXZpb3I6IHtcbiAgICAgICAgb3JpZ2luOiBvcmlnaW5zLlMzQnVja2V0T3JpZ2luLndpdGhPcmlnaW5BY2Nlc3NDb250cm9sKHNpdGVCdWNrZXQpLFxuICAgICAgICB2aWV3ZXJQcm90b2NvbFBvbGljeTogY2xvdWRmcm9udC5WaWV3ZXJQcm90b2NvbFBvbGljeS5SRURJUkVDVF9UT19IVFRQUyxcbiAgICAgICAgY2FjaGVQb2xpY3k6IGNsb3VkZnJvbnQuQ2FjaGVQb2xpY3kuQ0FDSElOR19PUFRJTUlaRUQsXG4gICAgICAgIHJlc3BvbnNlSGVhZGVyc1BvbGljeTogY2xvdWRmcm9udC5SZXNwb25zZUhlYWRlcnNQb2xpY3kuU0VDVVJJVFlfSEVBREVSUyxcbiAgICAgICAgY29tcHJlc3M6IHRydWUsXG4gICAgICB9LFxuICAgICAgYWRkaXRpb25hbEJlaGF2aW9yczoge1xuICAgICAgICBcIi9hcGkvKlwiOiB7XG4gICAgICAgICAgb3JpZ2luOiBuZXcgb3JpZ2lucy5IdHRwT3JpZ2luKGAke2h0dHBBcGkuYXBpSWR9LmV4ZWN1dGUtYXBpLiR7dGhpcy5yZWdpb259LmFtYXpvbmF3cy5jb21gKSxcbiAgICAgICAgICB2aWV3ZXJQcm90b2NvbFBvbGljeTogY2xvdWRmcm9udC5WaWV3ZXJQcm90b2NvbFBvbGljeS5IVFRQU19PTkxZLFxuICAgICAgICAgIGFsbG93ZWRNZXRob2RzOiBjbG91ZGZyb250LkFsbG93ZWRNZXRob2RzLkFMTE9XX0FMTCxcbiAgICAgICAgICBjYWNoZVBvbGljeTogYXBpQ2FjaGVQb2xpY3ksXG4gICAgICAgICAgb3JpZ2luUmVxdWVzdFBvbGljeTogY2xvdWRmcm9udC5PcmlnaW5SZXF1ZXN0UG9saWN5LkFMTF9WSUVXRVJfRVhDRVBUX0hPU1RfSEVBREVSLFxuICAgICAgICAgIHJlc3BvbnNlSGVhZGVyc1BvbGljeTogY2xvdWRmcm9udC5SZXNwb25zZUhlYWRlcnNQb2xpY3kuU0VDVVJJVFlfSEVBREVSUyxcbiAgICAgICAgfSxcbiAgICAgIH0sXG4gICAgfSk7XG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zKGRpc3RyaWJ1dGlvbiwgW1xuICAgICAgeyBpZDogXCJBd3NTb2x1dGlvbnMtQ0ZSMVwiLCByZWFzb246IFwiTm8gZ2VvIHJlc3RyaWN0aW9uIGZvciB0aGlzIHNhbXBsZS5cIiB9LFxuICAgICAgeyBpZDogXCJBd3NTb2x1dGlvbnMtQ0ZSMlwiLCByZWFzb246IFwiV0FGIGlzIG9wdGlvbmFsIGZvciB0aGlzIHNhbXBsZTsgdGhlIEFQSSBhbmQgcnVudGltZSByZXF1aXJlIENvZ25pdG8gdG9rZW5zLlwiIH0sXG4gICAgICB7IGlkOiBcIkF3c1NvbHV0aW9ucy1DRlIzXCIsIHJlYXNvbjogXCJBY2Nlc3MgbG9nZ2luZyBpcyBvcHRpb25hbCBmb3IgdGhpcyBzYW1wbGUuXCIgfSxcbiAgICBdKTtcblxuICAgIG5ldyBzM2RlcGxveS5CdWNrZXREZXBsb3ltZW50KHRoaXMsIFwiRGVwbG95V2ViQXBwXCIsIHtcbiAgICAgIGRlc3RpbmF0aW9uQnVja2V0OiBzaXRlQnVja2V0LFxuICAgICAgZGlzdHJpYnV0aW9uLFxuICAgICAgZGlzdHJpYnV0aW9uUGF0aHM6IFtcIi8qXCJdLFxuICAgICAgLy8gUmV2YWxpZGF0ZSBvbiBldmVyeSBsb2FkIHNvIG5ldyBkZXBsb3ltZW50cyBzaG93IHVwIGltbWVkaWF0ZWx5LlxuICAgICAgY2FjaGVDb250cm9sOiBbczNkZXBsb3kuQ2FjaGVDb250cm9sLmZyb21TdHJpbmcoXCJuby1jYWNoZVwiKV0sXG4gICAgICBtZW1vcnlMaW1pdDogNTEyLFxuICAgICAgc291cmNlczogW1xuICAgICAgICBzM2RlcGxveS5Tb3VyY2UuYXNzZXQoV0VCX0RJU1QpLFxuICAgICAgICBzM2RlcGxveS5Tb3VyY2UuanNvbkRhdGEoXCJjb25maWcuanNvblwiLCB7XG4gICAgICAgICAgbW9kZTogXCJhZ2VudGNvcmVcIixcbiAgICAgICAgICByZWdpb246IHRoaXMucmVnaW9uLFxuICAgICAgICAgIHJ1bnRpbWVBcm46IHJ1bnRpbWUuYWdlbnRSdW50aW1lQXJuLFxuICAgICAgICAgIHF1YWxpZmllcjogXCJERUZBVUxUXCIsXG4gICAgICAgICAgY29nbml0bzogeyBkb21haW46IGxvZ2luRG9tYWluLCBjbGllbnRJZDogd2ViQ2xpZW50LnVzZXJQb29sQ2xpZW50SWQgfSxcbiAgICAgICAgfSksXG4gICAgICBdLFxuICAgIH0pO1xuXG4gICAgbmV3IHJvdXRlNTMuQVJlY29yZCh0aGlzLCBcIkFsaWFzQVwiLCB7XG4gICAgICB6b25lOiBob3N0ZWRab25lLFxuICAgICAgcmVjb3JkTmFtZTogcHJvcHMuYXBpTmFtZSxcbiAgICAgIHRhcmdldDogcm91dGU1My5SZWNvcmRUYXJnZXQuZnJvbUFsaWFzKG5ldyB0YXJnZXRzLkNsb3VkRnJvbnRUYXJnZXQoZGlzdHJpYnV0aW9uKSksXG4gICAgfSk7XG4gICAgbmV3IHJvdXRlNTMuQWFhYVJlY29yZCh0aGlzLCBcIkFsaWFzQUFBQVwiLCB7XG4gICAgICB6b25lOiBob3N0ZWRab25lLFxuICAgICAgcmVjb3JkTmFtZTogcHJvcHMuYXBpTmFtZSxcbiAgICAgIHRhcmdldDogcm91dGU1My5SZWNvcmRUYXJnZXQuZnJvbUFsaWFzKG5ldyB0YXJnZXRzLkNsb3VkRnJvbnRUYXJnZXQoZGlzdHJpYnV0aW9uKSksXG4gICAgfSk7XG5cbiAgICAvLyAtLS0tIGNkay1uYWc6IGZpbmRpbmdzIG9uIENESy1tYW5hZ2VkIGhlbHBlcnMgYW5kIHNjb3BlZCB3aWxkY2FyZHMuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFN0YWNrU3VwcHJlc3Npb25zKHRoaXMsIFtcbiAgICAgIHsgaWQ6IFwiQXdzU29sdXRpb25zLUlBTTRcIiwgcmVhc29uOiBcIkNESy1tYW5hZ2VkIGhlbHBlciBMYW1iZGFzIHVzZSBBV1NMYW1iZGFCYXNpY0V4ZWN1dGlvblJvbGUuXCIgfSxcbiAgICAgIHtcbiAgICAgICAgaWQ6IFwiQXdzU29sdXRpb25zLUlBTTVcIixcbiAgICAgICAgcmVhc29uOlxuICAgICAgICAgIFwiV2lsZGNhcmRzIGFyZSBzY29wZWQ6IC88YXBpTmFtZT4vbWNwLyogcGFyYW1ldGVycywgS01TIG9ubHkgdmlhIFNTTSwgQWdlbnRDb3JlIGxvZyBncm91cHMsIGFuZCBDREstbWFuYWdlZCBkZXBsb3ltZW50IGhlbHBlcnMuXCIsXG4gICAgICB9LFxuICAgICAgeyBpZDogXCJBd3NTb2x1dGlvbnMtTDFcIiwgcmVhc29uOiBcIkNESy1tYW5hZ2VkIGhlbHBlciBMYW1iZGFzIHBpbiB0aGVpciBvd24gcnVudGltZS5cIiB9LFxuICAgICAgeyBpZDogXCJBd3NTb2x1dGlvbnMtQVBJRzRcIiwgcmVhc29uOiBcIkFsbCByb3V0ZXMgdXNlIHRoZSBDb2duaXRvIEpXVCBhdXRob3JpemVyLlwiIH0sXG4gICAgICB7IGlkOiBcIkF3c1NvbHV0aW9ucy1DT0c0XCIsIHJlYXNvbjogXCJSb3V0ZXMgdXNlIGFuIEhUVFAgQVBJIEpXVCBhdXRob3JpemVyIGJhY2tlZCBieSB0aGUgQ29nbml0byB1c2VyIHBvb2wuXCIgfSxcbiAgICBdKTtcblxuICAgIC8vIC0tLS0gRGFzaGJvYXJkOiB0aW1lIGZyb20gYSBjbGllbnQgY3JlYXRpbmcgYSBzZXNzaW9uIHRvIGEgdXNhYmxlIGNvbm5lY3Rpb24uXG4gICAgY29uc3QgbXMgPSAobWV0cmljTmFtZTogc3RyaW5nLCBzdGF0aXN0aWM6IHN0cmluZywgZGltZW5zaW9uc01hcDogUmVjb3JkPHN0cmluZywgc3RyaW5nPiA9IHt9LCBsYWJlbD86IHN0cmluZykgPT5cbiAgICAgIG5ldyBjbG91ZHdhdGNoLk1ldHJpYyh7XG4gICAgICAgIG5hbWVzcGFjZTogbWV0cmljc05hbWVzcGFjZSxcbiAgICAgICAgbWV0cmljTmFtZSxcbiAgICAgICAgc3RhdGlzdGljLFxuICAgICAgICBkaW1lbnNpb25zTWFwLFxuICAgICAgICBwZXJpb2Q6IGNkay5EdXJhdGlvbi5taW51dGVzKDUpLFxuICAgICAgICBsYWJlbDogbGFiZWwgPz8gYCR7bWV0cmljTmFtZX0gJHtzdGF0aXN0aWN9YCxcbiAgICAgIH0pO1xuICAgIGNvbnN0IGNsaWVudFBoYXNlcyA9IFtcIldlYlNvY2tldE9wZW5Nc1wiLCBcIkhhbmRzaGFrZU1zXCIsIFwiQ29ubmVjdE1zXCJdO1xuICAgIGNvbnN0IGRhc2hib2FyZCA9IG5ldyBjbG91ZHdhdGNoLkRhc2hib2FyZCh0aGlzLCBcIlNlc3Npb25TdGFydERhc2hib2FyZFwiLCB7XG4gICAgICBkYXNoYm9hcmROYW1lOiBgJHtwcm9wcy5hcGlOYW1lfS1zZXNzaW9uLXN0YXJ0YCxcbiAgICAgIGRlZmF1bHRJbnRlcnZhbDogY2RrLkR1cmF0aW9uLmhvdXJzKDI0KSxcbiAgICB9KTtcbiAgICBkYXNoYm9hcmQuYWRkV2lkZ2V0cyhcbiAgICAgIG5ldyBjbG91ZHdhdGNoLlRleHRXaWRnZXQoe1xuICAgICAgICB3aWR0aDogMjQsXG4gICAgICAgIGhlaWdodDogMixcbiAgICAgICAgbWFya2Rvd246XG4gICAgICAgICAgXCIqKk5ldyBzZXNzaW9uIOKGkiBjb25uZWN0aW9uKiosIG1lYXN1cmVkIGJ5IHRoZSBjbGllbnRzIGZyb20gdGhlIG1vbWVudCB0aGV5IGNyZWF0ZSBhIHJ1bnRpbWUgc2Vzc2lvbjogXCIgK1xuICAgICAgICAgIFwiYFdlYlNvY2tldE9wZW5Nc2AgKEhUVFAgMTAxLCBpbmNsdWRlcyB0aGUgbWljcm9WTSByZXN0b3JlKSwgYEhhbmRzaGFrZU1zYCAoRW5naW5lLklPIG9wZW4pLCBgQ29ubmVjdE1zYCAodXNhYmxlKS4gXCIgK1xuICAgICAgICAgIFwiU2VydmVyIHBoYXNlcyBhcmUgbWVhc3VyZWQgaW5zaWRlIHRoZSBtaWNyb1ZNLlwiLFxuICAgICAgfSlcbiAgICApO1xuICAgIGRhc2hib2FyZC5hZGRXaWRnZXRzKFxuICAgICAgLi4uW1wid2ViXCIsIFwiaW9zXCJdLm1hcChcbiAgICAgICAgKGNsaWVudCkgPT5cbiAgICAgICAgICBuZXcgY2xvdWR3YXRjaC5HcmFwaFdpZGdldCh7XG4gICAgICAgICAgICB0aXRsZTogYCR7Y2xpZW50fTogbmV3IHNlc3Npb24g4oaSIGNvbm5lY3RlZCAobXMpYCxcbiAgICAgICAgICAgIHdpZHRoOiAxMixcbiAgICAgICAgICAgIGxlZnQ6IGNsaWVudFBoYXNlcy5mbGF0TWFwKChtKSA9PlxuICAgICAgICAgICAgICBbXCJwNTBcIiwgXCJwOTBcIl0ubWFwKChzdGF0KSA9PiBtcyhtLCBzdGF0LCB7IENsaWVudDogY2xpZW50LCBDb25uZWN0aW9uOiBcIm5ld1wiIH0pKVxuICAgICAgICAgICAgKSxcbiAgICAgICAgICB9KVxuICAgICAgKVxuICAgICk7XG4gICAgZGFzaGJvYXJkLmFkZFdpZGdldHMoXG4gICAgICBuZXcgY2xvdWR3YXRjaC5HcmFwaFdpZGdldCh7XG4gICAgICAgIHRpdGxlOiBcIlNlcnZlcjogZmlyc3QgY29ubmVjdGlvbiBhZnRlciByZXN0b3JlIChtcylcIixcbiAgICAgICAgd2lkdGg6IDEyLFxuICAgICAgICBsZWZ0OiBbXCJSZXN0b3JlVG9VcGdyYWRlTXNcIiwgXCJSZWFkaW5lc3NHYXRlTXNcIiwgXCJTZWNyZXRzTG9hZE1zXCIsIFwiVXBncmFkZVRvQ29ubmVjdGVkTXNcIl0uZmxhdE1hcCgobSkgPT5cbiAgICAgICAgICBbXCJwNTBcIiwgXCJwOTBcIl0ubWFwKChzdGF0KSA9PiBtcyhtLCBzdGF0LCB7IENvbm5lY3Rpb246IFwiZmlyc3RcIiB9KSlcbiAgICAgICAgKSxcbiAgICAgIH0pLFxuICAgICAgbmV3IGNsb3Vkd2F0Y2guR3JhcGhXaWRnZXQoe1xuICAgICAgICB0aXRsZTogXCJTZXNzaW9ucyBhbmQgcmVjb25uZWN0c1wiLFxuICAgICAgICB3aWR0aDogMTIsXG4gICAgICAgIGxlZnQ6IFtcbiAgICAgICAgICBtcyhcIkNvbm5lY3RNc1wiLCBcIlNhbXBsZUNvdW50XCIsIHsgQ2xpZW50OiBcIndlYlwiLCBDb25uZWN0aW9uOiBcIm5ld1wiIH0sIFwid2ViIG5ldyBzZXNzaW9uc1wiKSxcbiAgICAgICAgICBtcyhcIkNvbm5lY3RNc1wiLCBcIlNhbXBsZUNvdW50XCIsIHsgQ2xpZW50OiBcImlvc1wiLCBDb25uZWN0aW9uOiBcIm5ld1wiIH0sIFwiaW9zIG5ldyBzZXNzaW9uc1wiKSxcbiAgICAgICAgICBtcyhcIkNvbm5lY3RNc1wiLCBcIlNhbXBsZUNvdW50XCIsIHsgQ2xpZW50OiBcIndlYlwiLCBDb25uZWN0aW9uOiBcInJlY29ubmVjdFwiIH0sIFwid2ViIHJlY29ubmVjdHNcIiksXG4gICAgICAgICAgbXMoXCJDb25uZWN0TXNcIiwgXCJTYW1wbGVDb3VudFwiLCB7IENsaWVudDogXCJpb3NcIiwgQ29ubmVjdGlvbjogXCJyZWNvbm5lY3RcIiB9LCBcImlvcyByZWNvbm5lY3RzXCIpLFxuICAgICAgICAgIG1zKFwiTWNwSW5pdE1zXCIsIFwicDkwXCIsIHt9LCBcIk1DUCBpbml0IHA5MCAobXMpXCIpLFxuICAgICAgICBdLFxuICAgICAgfSlcbiAgICApO1xuXG4gICAgbmV3IGNkay5DZm5PdXRwdXQodGhpcywgXCJTZXNzaW9uU3RhcnREYXNoYm9hcmRVcmxcIiwge1xuICAgICAgdmFsdWU6IGBodHRwczovLyR7dGhpcy5yZWdpb259LmNvbnNvbGUuYXdzLmFtYXpvbi5jb20vY2xvdWR3YXRjaC9ob21lP3JlZ2lvbj0ke3RoaXMucmVnaW9ufSNkYXNoYm9hcmRzL2Rhc2hib2FyZC8ke3Byb3BzLmFwaU5hbWV9LXNlc3Npb24tc3RhcnRgLFxuICAgIH0pO1xuICAgIG5ldyBjZGsuQ2ZuT3V0cHV0KHRoaXMsIFwiQXBwVVJMXCIsIHsgdmFsdWU6IGFwcFVybCB9KTtcbiAgICBuZXcgY2RrLkNmbk91dHB1dCh0aGlzLCBcIlJ1bnRpbWVBcm5cIiwgeyB2YWx1ZTogcnVudGltZS5hZ2VudFJ1bnRpbWVBcm4gfSk7XG4gICAgbmV3IGNkay5DZm5PdXRwdXQodGhpcywgXCJXZWJDbGllbnRJZFwiLCB7IHZhbHVlOiB3ZWJDbGllbnQudXNlclBvb2xDbGllbnRJZCB9KTtcbiAgICBuZXcgY2RrLkNmbk91dHB1dCh0aGlzLCBcIkFwcFNlY3JldEFyblwiLCB7IHZhbHVlOiBhcHBTZWNyZXQuc2VjcmV0QXJuIH0pO1xuICAgIG5ldyBjZGsuQ2ZuT3V0cHV0KHRoaXMsIFwiTG9naW5Eb21haW5cIiwgeyB2YWx1ZTogbG9naW5Eb21haW4gfSk7XG4gIH1cbn1cbiJdfQ==