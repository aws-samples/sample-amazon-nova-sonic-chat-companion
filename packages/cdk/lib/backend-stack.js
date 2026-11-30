"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SonicBackendStack = void 0;
const cdk = require("aws-cdk-lib");
const aws_ecs_patterns_1 = require("aws-cdk-lib/aws-ecs-patterns");
const aws_ecs_1 = require("aws-cdk-lib/aws-ecs");
const aws_elasticloadbalancingv2_1 = require("aws-cdk-lib/aws-elasticloadbalancingv2");
const aws_ecr_assets_1 = require("aws-cdk-lib/aws-ecr-assets");
const cognito = require("aws-cdk-lib/aws-cognito");
const route53 = require("aws-cdk-lib/aws-route53");
const ec2 = require("aws-cdk-lib/aws-ec2");
const ssm = require("aws-cdk-lib/aws-ssm");
const path = require("path");
const aws_elasticloadbalancingv2_actions_1 = require("aws-cdk-lib/aws-elasticloadbalancingv2-actions");
const aws_iam_1 = require("aws-cdk-lib/aws-iam");
const dotenv = require("dotenv");
const fs_1 = require("fs");
const cdk_nag_1 = require("cdk-nag");
class SonicBackendStack extends cdk.Stack {
    constructor(scope, id, props) {
        super(scope, id, props);
        const fqdn = `${props.apiName}.${props.domainName}`;
        const hostedZoneId = route53.HostedZone.fromLookup(this, "hosted-zone", {
            domainName: props.domainName,
        });
        const container = new aws_ecr_assets_1.DockerImageAsset(this, "sonic-server-image", {
            directory: path.join(__dirname, "..", "docker"),
            platform: aws_ecr_assets_1.Platform.LINUX_AMD64,
        });
        const sonicServerRole = new aws_iam_1.Role(this, "sonicServerRole", {
            assumedBy: new aws_iam_1.ServicePrincipal("ecs-tasks.amazonaws.com"),
        });
        sonicServerRole.addToPolicy(new cdk.aws_iam.PolicyStatement({
            actions: [
                "bedrock:InvokeModel",
                "bedrock:InvokeModelWithResponseStream",
                "bedrock:InvokeModelWithBidirectionalStream",
            ],
            resources: [
                `arn:aws:bedrock:${this.region}::foundation-model/amazon.nova-2-5-sonic`,
            ],
        }));
        // Add Parameter Store permissions for MCP tool configuration
        sonicServerRole.addToPolicy(new aws_iam_1.PolicyStatement({
            actions: [
                "ssm:GetParameter",
                "ssm:GetParameters",
                "ssm:PutParameter",
                "ssm:DeleteParameter",
                "ssm:DescribeParameters",
            ],
            resources: [
                `arn:aws:ssm:${this.region}:${this.account}:parameter/${props.apiName}/mcp/*`,
            ],
        }));
        // Add KMS permissions for SecureString decryption/encryption
        sonicServerRole.addToPolicy(new aws_iam_1.PolicyStatement({
            actions: ["kms:Decrypt", "kms:Encrypt", "kms:DescribeKey"],
            resources: ["*"],
            conditions: {
                StringEquals: {
                    "kms:ViaService": `ssm.${this.region}.amazonaws.com`,
                },
            },
        }));
        cdk_nag_1.NagSuppressions.addResourceSuppressionsByPath(this, "/SonicBackendStack/sonicServerRole/DefaultPolicy/Resource", [
            {
                id: "AwsSolutions-IAM5",
                reason: "No wildcard",
            },
        ]);
        // Create parameters in Parameter Store with environment variables from .env file
        const envVars = dotenv.parse((0, fs_1.readFileSync)("../api/.env").toString("utf8"));
        const parameters = {};
        // Create SSM parameters for each environment variable
        Object.entries(envVars).forEach(([key, value]) => {
            parameters[key] = new ssm.StringParameter(this, `AppEnvVar-${key}`, {
                parameterName: `/${props.apiName}/env/${key}`,
                stringValue: value,
                description: `Environment variable ${key} for ${props.apiName}`,
                tier: ssm.ParameterTier.STANDARD,
            });
        });
        parameters["API_NAME"] = new ssm.StringParameter(this, `AppEnvVar-API_NAME`, {
            parameterName: `/${props.apiName}/env/API_NAME`,
            stringValue: props.apiName,
            description: `Environment variable API_NAME for ${props.apiName}`,
            tier: ssm.ParameterTier.STANDARD,
        });
        // Grant the task role permission to read the parameters
        sonicServerRole.addToPolicy(new aws_iam_1.PolicyStatement({
            actions: ["ssm:GetParameters", "ssm:GetParameter"],
            resources: Object.values(parameters).map((param) => param.parameterArn),
        }));
        const aLBService = new aws_ecs_patterns_1.ApplicationLoadBalancedFargateService(this, "tg", {
            assignPublicIp: false,
            desiredCount: 1,
            domainName: fqdn,
            domainZone: hostedZoneId,
            protocol: aws_elasticloadbalancingv2_1.ApplicationProtocol.HTTPS,
            redirectHTTP: false,
            taskImageOptions: {
                image: aws_ecs_1.ContainerImage.fromDockerImageAsset(container),
                containerPort: 3000,
                taskRole: sonicServerRole,
                secrets: Object.entries(parameters).reduce((acc, [key, param]) => {
                    acc[key] = aws_ecs_1.Secret.fromSsmParameter(param);
                    return acc;
                }, {}),
            },
            cpu: 1024,
            memoryLimitMiB: 2048,
            enableExecuteCommand: true,
        });
        cdk_nag_1.NagSuppressions.addResourceSuppressionsByPath(this, "/SonicBackendStack/tg/TaskDef/ExecutionRole/DefaultPolicy/Resource", [
            {
                id: "AwsSolutions-IAM5",
                reason: "This is the default role",
            },
        ]);
        //This can be further restricted to allow egress from LB -> a security group that controls access
        //For now we're allowing outbound 443 to anywhere so that the LB can reach Cognito to verify tokens
        aLBService.loadBalancer.connections.allowToAnyIpv4(ec2.Port.tcp(443), "Allow ALB to reach Cognito to verify tokens");
        aLBService.loadBalancer.connections.allowFromAnyIpv4(ec2.Port.tcp(443), "Allow access to the load balancer");
        cdk_nag_1.NagSuppressions.addResourceSuppressionsByPath(this, "/SonicBackendStack/tg/LB/SecurityGroup/Resource", [
            {
                id: "AwsSolutions-EC23",
                reason: "This is a public-facing load balancer that needs to be accessible on HTTPS port 443",
            },
        ]);
        cdk_nag_1.NagSuppressions.addResourceSuppressions(aLBService.loadBalancer, [
            {
                id: "AwsSolutions-ELB2",
                reason: "This is a load balancer for a demo.",
            },
        ]);
        cdk_nag_1.NagSuppressions.addResourceSuppressions(aLBService.cluster.vpc, [
            { id: "AwsSolutions-VPC7", reason: "This is a demo VPC" },
        ]);
        aLBService.targetGroup.configureHealthCheck({
            path: "/health",
            healthyHttpCodes: "200",
        });
        // Enable Container Insights for the cluster
        const cfnCluster = aLBService.cluster.node
            .defaultChild;
        cfnCluster.addPropertyOverride("ClusterSettings", [
            {
                Name: "containerInsights",
                Value: "enabled",
            },
        ]);
        cdk_nag_1.NagSuppressions.addResourceSuppressions(aLBService.cluster, [
            {
                id: "AwsSolutions-ECS4",
                reason: "This is a demo cluster.",
            },
        ]);
        //Cognito resources
        //TODO: Allow users to provide their own user pool
        const userPool = new cognito.UserPool(this, "SonicUserPool", {
            featurePlan: cognito.FeaturePlan.ESSENTIALS,
            // Kept on stack deletion: the AgentCore stack can share this pool.
            removalPolicy: cdk.RemovalPolicy.RETAIN,
            passwordPolicy: {
                minLength: 8,
                requireDigits: true,
                requireLowercase: true,
                requireSymbols: true,
                requireUppercase: true,
            },
        });
        cdk_nag_1.NagSuppressions.addResourceSuppressions(userPool, [
            {
                id: "AwsSolutions-COG2",
                reason: "This is a demo application.",
            },
            {
                id: "AwsSolutions-COG3",
                reason: "This is a demo application.",
            },
        ]);
        const userPoolClient = new cognito.UserPoolClient(this, "Client", {
            userPool,
            // Required minimal configuration for use with an ELB
            generateSecret: true,
            authFlows: {
                userPassword: true,
            },
            oAuth: {
                flows: {
                    authorizationCodeGrant: true,
                },
                scopes: [cognito.OAuthScope.EMAIL],
                callbackUrls: [`https://${fqdn}/oauth2/idpresponse`],
            },
        });
        const cfnClient = userPoolClient.node
            .defaultChild;
        cfnClient.addPropertyOverride("RefreshTokenValidity", 7);
        cfnClient.addPropertyOverride("SupportedIdentityProviders", ["COGNITO"]);
        const userPoolDomain = new cognito.UserPoolDomain(this, "Domain", {
            userPool,
            cognitoDomain: {
                domainPrefix: `${props.apiName}-users`,
            },
        });
        //Cognito resources
        //All requests to be authenticated by Cognito
        aLBService.listener.addAction("manifest-json", {
            action: aws_elasticloadbalancingv2_1.ListenerAction.forward([aLBService.targetGroup]),
            conditions: [
                aws_elasticloadbalancingv2_1.ListenerCondition.pathPatterns([
                    "/manifest.json",
                    "/icons/*",
                    "/oauth2/*",
                ]),
            ],
            priority: 1,
        });
        aLBService.listener.addAction("cognito-rule", {
            action: new aws_elasticloadbalancingv2_actions_1.AuthenticateCognitoAction({
                userPool,
                userPoolClient,
                userPoolDomain,
                sessionTimeout: cdk.Duration.days(7),
                next: aws_elasticloadbalancingv2_1.ListenerAction.forward([aLBService.targetGroup]),
                onUnauthenticatedRequest: aws_elasticloadbalancingv2_1.UnauthenticatedAction.AUTHENTICATE,
            }),
        });
        new cdk.CfnOutput(this, "UserPool", {
            description: "Amazon Cognito UserPool User management console",
            value: `https://console.aws.amazon.com/cognito/v2/idp/user-pools/${userPool.userPoolId}/user-management/users`,
        });
        new cdk.CfnOutput(this, "AppURL", {
            description: "Application URL",
            value: `https://${fqdn}`,
        });
    }
}
exports.SonicBackendStack = SonicBackendStack;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiYmFja2VuZC1zdGFjay5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbImJhY2tlbmQtc3RhY2sudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7O0FBQUEsbUNBQW1DO0FBRW5DLG1FQUFxRjtBQUNyRixpREFBMEU7QUFDMUUsdUZBS2dEO0FBQ2hELCtEQUF3RTtBQUN4RSxtREFBbUQ7QUFDbkQsbURBQW1EO0FBQ25ELDJDQUEyQztBQUMzQywyQ0FBMkM7QUFDM0MsNkJBQTZCO0FBQzdCLHVHQUEyRjtBQUUzRixpREFBOEU7QUFDOUUsaUNBQWlDO0FBQ2pDLDJCQUFrQztBQUNsQyxxQ0FBMEM7QUFRMUMsTUFBYSxpQkFBa0IsU0FBUSxHQUFHLENBQUMsS0FBSztJQUM5QyxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLEtBQWlCO1FBQ3pELEtBQUssQ0FBQyxLQUFLLEVBQUUsRUFBRSxFQUFFLEtBQUssQ0FBQyxDQUFDO1FBQ3hCLE1BQU0sSUFBSSxHQUFHLEdBQUcsS0FBSyxDQUFDLE9BQU8sSUFBSSxLQUFLLENBQUMsVUFBVSxFQUFFLENBQUM7UUFFcEQsTUFBTSxZQUFZLEdBQUcsT0FBTyxDQUFDLFVBQVUsQ0FBQyxVQUFVLENBQUMsSUFBSSxFQUFFLGFBQWEsRUFBRTtZQUN0RSxVQUFVLEVBQUUsS0FBSyxDQUFDLFVBQVU7U0FDN0IsQ0FBQyxDQUFDO1FBRUgsTUFBTSxTQUFTLEdBQUcsSUFBSSxpQ0FBZ0IsQ0FBQyxJQUFJLEVBQUUsb0JBQW9CLEVBQUU7WUFDakUsU0FBUyxFQUFFLElBQUksQ0FBQyxJQUFJLENBQUMsU0FBUyxFQUFFLElBQUksRUFBRSxRQUFRLENBQUM7WUFDL0MsUUFBUSxFQUFFLHlCQUFRLENBQUMsV0FBVztTQUMvQixDQUFDLENBQUM7UUFFSCxNQUFNLGVBQWUsR0FBRyxJQUFJLGNBQUksQ0FBQyxJQUFJLEVBQUUsaUJBQWlCLEVBQUU7WUFDeEQsU0FBUyxFQUFFLElBQUksMEJBQWdCLENBQUMseUJBQXlCLENBQUM7U0FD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LEVBQUUsVUFBVSxFQUFFO1lBQ2xDLFdBQVcsRUFBRSxpREFBaUQ7WUFDOUQsS0FBSyxFQUFFLDREQUE0RCxRQUFRLENBQUMsVUFBVSx3QkFBd0I7U0FDL0csQ0FBQyxDQUFDO1FBRUgsSUFBSSxHQUFHLENBQUMsU0FBUyxDQUFDLElBQUksRUFBRSxRQUFRLEVBQUU7WUFDaEMsV0FBVyxFQUFFLGlCQUFpQjtZQUM5QixLQUFLLEVBQUUsV0FBVyxJQUFJLEVBQUU7U0FDekIsQ0FBQyxDQUFDO0lBQ0wsQ0FBQztDQUNGO0FBNVJELDhDQTRSQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCAqIGFzIGNkayBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCB7IENvbnN0cnVjdCB9IGZyb20gXCJjb25zdHJ1Y3RzXCI7XG5pbXBvcnQgeyBBcHBsaWNhdGlvbkxvYWRCYWxhbmNlZEZhcmdhdGVTZXJ2aWNlIH0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1lY3MtcGF0dGVybnNcIjtcbmltcG9ydCB7IENvbnRhaW5lckltYWdlLCBTZWNyZXQgYXMgRWNzU2VjcmV0IH0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1lY3NcIjtcbmltcG9ydCB7XG4gIEFwcGxpY2F0aW9uUHJvdG9jb2wsXG4gIExpc3RlbmVyQWN0aW9uLFxuICBMaXN0ZW5lckNvbmRpdGlvbixcbiAgVW5hdXRoZW50aWNhdGVkQWN0aW9uLFxufSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWVsYXN0aWNsb2FkYmFsYW5jaW5ndjJcIjtcbmltcG9ydCB7IERvY2tlckltYWdlQXNzZXQsIFBsYXRmb3JtIH0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1lY3ItYXNzZXRzXCI7XG5pbXBvcnQgKiBhcyBjb2duaXRvIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtY29nbml0b1wiO1xuaW1wb3J0ICogYXMgcm91dGU1MyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXJvdXRlNTNcIjtcbmltcG9ydCAqIGFzIGVjMiBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWVjMlwiO1xuaW1wb3J0ICogYXMgc3NtIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtc3NtXCI7XG5pbXBvcnQgKiBhcyBwYXRoIGZyb20gXCJwYXRoXCI7XG5pbXBvcnQgeyBBdXRoZW50aWNhdGVDb2duaXRvQWN0aW9uIH0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1lbGFzdGljbG9hZGJhbGFuY2luZ3YyLWFjdGlvbnNcIjtcblxuaW1wb3J0IHsgUm9sZSwgU2VydmljZVByaW5jaXBhbCwgUG9saWN5U3RhdGVtZW50IH0gZnJvbSBcImF3cy1jZGstbGliL2F3cy1pYW1cIjtcbmltcG9ydCAqIGFzIGRvdGVudiBmcm9tIFwiZG90ZW52XCI7XG5pbXBvcnQgeyByZWFkRmlsZVN5bmMgfSBmcm9tIFwiZnNcIjtcbmltcG9ydCB7IE5hZ1N1cHByZXNzaW9ucyB9IGZyb20gXCJjZGstbmFnXCI7XG5cbmV4cG9ydCBpbnRlcmZhY2UgU3RhY2tQcm9wcyBleHRlbmRzIGNkay5TdGFja1Byb3BzIHtcbiAgZG9tYWluTmFtZTogc3RyaW5nO1xuICBhcGlOYW1lOiBzdHJpbmc7XG4gIGFjY2Vzc0xvZ2dpbmc/OiBib29sZWFuO1xufVxuXG5leHBvcnQgY2xhc3MgU29uaWNCYWNrZW5kU3RhY2sgZXh0ZW5kcyBjZGsuU3RhY2sge1xuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogU3RhY2tQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCwgcHJvcHMpO1xuICAgIGNvbnN0IGZxZG4gPSBgJHtwcm9wcy5hcGlOYW1lfS4ke3Byb3BzLmRvbWFpbk5hbWV9YDtcblxuICAgIGNvbnN0IGhvc3RlZFpvbmVJZCA9IHJvdXRlNTMuSG9zdGVkWm9uZS5mcm9tTG9va3VwKHRoaXMsIFwiaG9zdGVkLXpvbmVcIiwge1xuICAgICAgZG9tYWluTmFtZTogcHJvcHMuZG9tYWluTmFtZSxcbiAgICB9KTtcblxuICAgIGNvbnN0IGNvbnRhaW5lciA9IG5ldyBEb2NrZXJJbWFnZUFzc2V0KHRoaXMsIFwic29uaWMtc2VydmVyLWltYWdlXCIsIHtcbiAgICAgIGRpcmVjdG9yeTogcGF0aC5qb2luKF9fZGlybmFtZSwgXCIuLlwiLCBcImRvY2tlclwiKSxcbiAgICAgIHBsYXRmb3JtOiBQbGF0Zm9ybS5MSU5VWF9BTUQ2NCxcbiAgICB9KTtcblxuICAgIGNvbnN0IHNvbmljU2VydmVyUm9sZSA9IG5ldyBSb2xlKHRoaXMsIFwic29uaWNTZXJ2ZXJSb2xlXCIsIHtcbiAgICAgIGFzc3VtZWRCeTogbmV3IFNlcnZpY2VQcmluY2lwYWwoXCJlY3MtdGFza3MuYW1hem9uYXdzLmNvbVwiKSxcbiAgICB9KTtcblxuICAgIHNvbmljU2VydmVyUm9sZS5hZGRUb1BvbGljeShcbiAgICAgIG5ldyBjZGsuYXdzX2lhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICBhY3Rpb25zOiBbXG4gICAgICAgICAgXCJiZWRyb2NrOkludm9rZU1vZGVsXCIsXG4gICAgICAgICAgXCJiZWRyb2NrOkludm9rZU1vZGVsV2l0aFJlc3BvbnNlU3RyZWFtXCIsXG4gICAgICAgICAgXCJiZWRyb2NrOkludm9rZU1vZGVsV2l0aEJpZGlyZWN0aW9uYWxTdHJlYW1cIixcbiAgICAgICAgXSxcbiAgICAgICAgcmVzb3VyY2VzOiBbXG4gICAgICAgICAgYGFybjphd3M6YmVkcm9jazoke3RoaXMucmVnaW9ufTo6Zm91bmRhdGlvbi1tb2RlbC9hbWF6b24ubm92YS0yLTUtc29uaWNgLFxuICAgICAgICBdLFxuICAgICAgfSlcbiAgICApO1xuXG4gICAgLy8gQWRkIFBhcmFtZXRlciBTdG9yZSBwZXJtaXNzaW9ucyBmb3IgTUNQIHRvb2wgY29uZmlndXJhdGlvblxuICAgIHNvbmljU2VydmVyUm9sZS5hZGRUb1BvbGljeShcbiAgICAgIG5ldyBQb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICBhY3Rpb25zOiBbXG4gICAgICAgICAgXCJzc206R2V0UGFyYW1ldGVyXCIsXG4gICAgICAgICAgXCJzc206R2V0UGFyYW1ldGVyc1wiLFxuICAgICAgICAgIFwic3NtOlB1dFBhcmFtZXRlclwiLFxuICAgICAgICAgIFwic3NtOkRlbGV0ZVBhcmFtZXRlclwiLFxuICAgICAgICAgIFwic3NtOkRlc2NyaWJlUGFyYW1ldGVyc1wiLFxuICAgICAgICBdLFxuICAgICAgICByZXNvdXJjZXM6IFtcbiAgICAgICAgICBgYXJuOmF3czpzc206JHt0aGlzLnJlZ2lvbn06JHt0aGlzLmFjY291bnR9OnBhcmFtZXRlci8ke3Byb3BzLmFwaU5hbWV9L21jcC8qYCxcbiAgICAgICAgXSxcbiAgICAgIH0pXG4gICAgKTtcblxuICAgIC8vIEFkZCBLTVMgcGVybWlzc2lvbnMgZm9yIFNlY3VyZVN0cmluZyBkZWNyeXB0aW9uL2VuY3J5cHRpb25cbiAgICBzb25pY1NlcnZlclJvbGUuYWRkVG9Qb2xpY3koXG4gICAgICBuZXcgUG9saWN5U3RhdGVtZW50KHtcbiAgICAgICAgYWN0aW9uczogW1wia21zOkRlY3J5cHRcIiwgXCJrbXM6RW5jcnlwdFwiLCBcImttczpEZXNjcmliZUtleVwiXSxcbiAgICAgICAgcmVzb3VyY2VzOiBbXCIqXCJdLFxuICAgICAgICBjb25kaXRpb25zOiB7XG4gICAgICAgICAgU3RyaW5nRXF1YWxzOiB7XG4gICAgICAgICAgICBcImttczpWaWFTZXJ2aWNlXCI6IGBzc20uJHt0aGlzLnJlZ2lvbn0uYW1hem9uYXdzLmNvbWAsXG4gICAgICAgICAgfSxcbiAgICAgICAgfSxcbiAgICAgIH0pXG4gICAgKTtcblxuICAgIE5hZ1N1cHByZXNzaW9ucy5hZGRSZXNvdXJjZVN1cHByZXNzaW9uc0J5UGF0aChcbiAgICAgIHRoaXMsXG4gICAgICBcIi9Tb25pY0JhY2tlbmRTdGFjay9zb25pY1NlcnZlclJvbGUvRGVmYXVsdFBvbGljeS9SZXNvdXJjZVwiLFxuICAgICAgW1xuICAgICAgICB7XG4gICAgICAgICAgaWQ6IFwiQXdzU29sdXRpb25zLUlBTTVcIixcbiAgICAgICAgICByZWFzb246IFwiTm8gd2lsZGNhcmRcIixcbiAgICAgICAgfSxcbiAgICAgIF1cbiAgICApO1xuXG4gICAgLy8gQ3JlYXRlIHBhcmFtZXRlcnMgaW4gUGFyYW1ldGVyIFN0b3JlIHdpdGggZW52aXJvbm1lbnQgdmFyaWFibGVzIGZyb20gLmVudiBmaWxlXG4gICAgY29uc3QgZW52VmFycyA9IGRvdGVudi5wYXJzZShyZWFkRmlsZVN5bmMoXCIuLi9hcGkvLmVudlwiKS50b1N0cmluZyhcInV0ZjhcIikpO1xuICAgIGNvbnN0IHBhcmFtZXRlcnM6IFJlY29yZDxzdHJpbmcsIHNzbS5TdHJpbmdQYXJhbWV0ZXI+ID0ge307XG5cbiAgICAvLyBDcmVhdGUgU1NNIHBhcmFtZXRlcnMgZm9yIGVhY2ggZW52aXJvbm1lbnQgdmFyaWFibGVcbiAgICBPYmplY3QuZW50cmllcyhlbnZWYXJzKS5mb3JFYWNoKChba2V5LCB2YWx1ZV0pID0+IHtcbiAgICAgIHBhcmFtZXRlcnNba2V5XSA9IG5ldyBzc20uU3RyaW5nUGFyYW1ldGVyKHRoaXMsIGBBcHBFbnZWYXItJHtrZXl9YCwge1xuICAgICAgICBwYXJhbWV0ZXJOYW1lOiBgLyR7cHJvcHMuYXBpTmFtZX0vZW52LyR7a2V5fWAsXG4gICAgICAgIHN0cmluZ1ZhbHVlOiB2YWx1ZSxcbiAgICAgICAgZGVzY3JpcHRpb246IGBFbnZpcm9ubWVudCB2YXJpYWJsZSAke2tleX0gZm9yICR7cHJvcHMuYXBpTmFtZX1gLFxuICAgICAgICB0aWVyOiBzc20uUGFyYW1ldGVyVGllci5TVEFOREFSRCxcbiAgICAgIH0pO1xuICAgIH0pO1xuXG4gICAgcGFyYW1ldGVyc1tcIkFQSV9OQU1FXCJdID0gbmV3IHNzbS5TdHJpbmdQYXJhbWV0ZXIoXG4gICAgICB0aGlzLFxuICAgICAgYEFwcEVudlZhci1BUElfTkFNRWAsXG4gICAgICB7XG4gICAgICAgIHBhcmFtZXRlck5hbWU6IGAvJHtwcm9wcy5hcGlOYW1lfS9lbnYvQVBJX05BTUVgLFxuICAgICAgICBzdHJpbmdWYWx1ZTogcHJvcHMuYXBpTmFtZSxcbiAgICAgICAgZGVzY3JpcHRpb246IGBFbnZpcm9ubWVudCB2YXJpYWJsZSBBUElfTkFNRSBmb3IgJHtwcm9wcy5hcGlOYW1lfWAsXG4gICAgICAgIHRpZXI6IHNzbS5QYXJhbWV0ZXJUaWVyLlNUQU5EQVJELFxuICAgICAgfVxuICAgICk7XG5cbiAgICAvLyBHcmFudCB0aGUgdGFzayByb2xlIHBlcm1pc3Npb24gdG8gcmVhZCB0aGUgcGFyYW1ldGVyc1xuICAgIHNvbmljU2VydmVyUm9sZS5hZGRUb1BvbGljeShcbiAgICAgIG5ldyBQb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICBhY3Rpb25zOiBbXCJzc206R2V0UGFyYW1ldGVyc1wiLCBcInNzbTpHZXRQYXJhbWV0ZXJcIl0sXG4gICAgICAgIHJlc291cmNlczogT2JqZWN0LnZhbHVlcyhwYXJhbWV0ZXJzKS5tYXAoKHBhcmFtKSA9PiBwYXJhbS5wYXJhbWV0ZXJBcm4pLFxuICAgICAgfSlcbiAgICApO1xuXG4gICAgY29uc3QgYUxCU2VydmljZSA9IG5ldyBBcHBsaWNhdGlvbkxvYWRCYWxhbmNlZEZhcmdhdGVTZXJ2aWNlKHRoaXMsIFwidGdcIiwge1xuICAgICAgYXNzaWduUHVibGljSXA6IGZhbHNlLFxuICAgICAgZGVzaXJlZENvdW50OiAxLFxuICAgICAgZG9tYWluTmFtZTogZnFkbixcbiAgICAgIGRvbWFpblpvbmU6IGhvc3RlZFpvbmVJZCxcbiAgICAgIHByb3RvY29sOiBBcHBsaWNhdGlvblByb3RvY29sLkhUVFBTLFxuICAgICAgcmVkaXJlY3RIVFRQOiBmYWxzZSxcbiAgICAgIHRhc2tJbWFnZU9wdGlvbnM6IHtcbiAgICAgICAgaW1hZ2U6IENvbnRhaW5lckltYWdlLmZyb21Eb2NrZXJJbWFnZUFzc2V0KGNvbnRhaW5lciksXG4gICAgICAgIGNvbnRhaW5lclBvcnQ6IDMwMDAsXG4gICAgICAgIHRhc2tSb2xlOiBzb25pY1NlcnZlclJvbGUsXG4gICAgICAgIHNlY3JldHM6IE9iamVjdC5lbnRyaWVzKHBhcmFtZXRlcnMpLnJlZHVjZShcbiAgICAgICAgICAoYWNjLCBba2V5LCBwYXJhbV0pID0+IHtcbiAgICAgICAgICAgIGFjY1trZXldID0gRWNzU2VjcmV0LmZyb21Tc21QYXJhbWV0ZXIocGFyYW0pO1xuICAgICAgICAgICAgcmV0dXJuIGFjYztcbiAgICAgICAgICB9LFxuICAgICAgICAgIHt9IGFzIFJlY29yZDxzdHJpbmcsIEVjc1NlY3JldD5cbiAgICAgICAgKSxcbiAgICAgIH0sXG4gICAgICBjcHU6IDEwMjQsXG4gICAgICBtZW1vcnlMaW1pdE1pQjogMjA0OCxcbiAgICAgIGVuYWJsZUV4ZWN1dGVDb21tYW5kOiB0cnVlLFxuICAgIH0pO1xuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zQnlQYXRoKFxuICAgICAgdGhpcyxcbiAgICAgIFwiL1NvbmljQmFja2VuZFN0YWNrL3RnL1Rhc2tEZWYvRXhlY3V0aW9uUm9sZS9EZWZhdWx0UG9saWN5L1Jlc291cmNlXCIsXG4gICAgICBbXG4gICAgICAgIHtcbiAgICAgICAgICBpZDogXCJBd3NTb2x1dGlvbnMtSUFNNVwiLFxuICAgICAgICAgIHJlYXNvbjogXCJUaGlzIGlzIHRoZSBkZWZhdWx0IHJvbGVcIixcbiAgICAgICAgfSxcbiAgICAgIF1cbiAgICApO1xuXG4gICAgLy9UaGlzIGNhbiBiZSBmdXJ0aGVyIHJlc3RyaWN0ZWQgdG8gYWxsb3cgZWdyZXNzIGZyb20gTEIgLT4gYSBzZWN1cml0eSBncm91cCB0aGF0IGNvbnRyb2xzIGFjY2Vzc1xuICAgIC8vRm9yIG5vdyB3ZSdyZSBhbGxvd2luZyBvdXRib3VuZCA0NDMgdG8gYW55d2hlcmUgc28gdGhhdCB0aGUgTEIgY2FuIHJlYWNoIENvZ25pdG8gdG8gdmVyaWZ5IHRva2Vuc1xuICAgIGFMQlNlcnZpY2UubG9hZEJhbGFuY2VyLmNvbm5lY3Rpb25zLmFsbG93VG9BbnlJcHY0KFxuICAgICAgZWMyLlBvcnQudGNwKDQ0MyksXG4gICAgICBcIkFsbG93IEFMQiB0byByZWFjaCBDb2duaXRvIHRvIHZlcmlmeSB0b2tlbnNcIlxuICAgICk7XG5cbiAgICBhTEJTZXJ2aWNlLmxvYWRCYWxhbmNlci5jb25uZWN0aW9ucy5hbGxvd0Zyb21BbnlJcHY0KFxuICAgICAgZWMyLlBvcnQudGNwKDQ0MyksXG4gICAgICBcIkFsbG93IGFjY2VzcyB0byB0aGUgbG9hZCBiYWxhbmNlclwiXG4gICAgKTtcblxuICAgIE5hZ1N1cHByZXNzaW9ucy5hZGRSZXNvdXJjZVN1cHByZXNzaW9uc0J5UGF0aChcbiAgICAgIHRoaXMsXG4gICAgICBcIi9Tb25pY0JhY2tlbmRTdGFjay90Zy9MQi9TZWN1cml0eUdyb3VwL1Jlc291cmNlXCIsXG4gICAgICBbXG4gICAgICAgIHtcbiAgICAgICAgICBpZDogXCJBd3NTb2x1dGlvbnMtRUMyM1wiLFxuICAgICAgICAgIHJlYXNvbjpcbiAgICAgICAgICAgIFwiVGhpcyBpcyBhIHB1YmxpYy1mYWNpbmcgbG9hZCBiYWxhbmNlciB0aGF0IG5lZWRzIHRvIGJlIGFjY2Vzc2libGUgb24gSFRUUFMgcG9ydCA0NDNcIixcbiAgICAgICAgfSxcbiAgICAgIF1cbiAgICApO1xuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zKGFMQlNlcnZpY2UubG9hZEJhbGFuY2VyLCBbXG4gICAgICB7XG4gICAgICAgIGlkOiBcIkF3c1NvbHV0aW9ucy1FTEIyXCIsXG4gICAgICAgIHJlYXNvbjogXCJUaGlzIGlzIGEgbG9hZCBiYWxhbmNlciBmb3IgYSBkZW1vLlwiLFxuICAgICAgfSxcbiAgICBdKTtcblxuICAgIE5hZ1N1cHByZXNzaW9ucy5hZGRSZXNvdXJjZVN1cHByZXNzaW9ucyhhTEJTZXJ2aWNlLmNsdXN0ZXIudnBjLCBbXG4gICAgICB7IGlkOiBcIkF3c1NvbHV0aW9ucy1WUEM3XCIsIHJlYXNvbjogXCJUaGlzIGlzIGEgZGVtbyBWUENcIiB9LFxuICAgIF0pO1xuXG4gICAgYUxCU2VydmljZS50YXJnZXRHcm91cC5jb25maWd1cmVIZWFsdGhDaGVjayh7XG4gICAgICBwYXRoOiBcIi9oZWFsdGhcIixcbiAgICAgIGhlYWx0aHlIdHRwQ29kZXM6IFwiMjAwXCIsXG4gICAgfSk7XG5cbiAgICAvLyBFbmFibGUgQ29udGFpbmVyIEluc2lnaHRzIGZvciB0aGUgY2x1c3RlclxuICAgIGNvbnN0IGNmbkNsdXN0ZXIgPSBhTEJTZXJ2aWNlLmNsdXN0ZXIubm9kZVxuICAgICAgLmRlZmF1bHRDaGlsZCBhcyBjZGsuYXdzX2Vjcy5DZm5DbHVzdGVyO1xuICAgIGNmbkNsdXN0ZXIuYWRkUHJvcGVydHlPdmVycmlkZShcIkNsdXN0ZXJTZXR0aW5nc1wiLCBbXG4gICAgICB7XG4gICAgICAgIE5hbWU6IFwiY29udGFpbmVySW5zaWdodHNcIixcbiAgICAgICAgVmFsdWU6IFwiZW5hYmxlZFwiLFxuICAgICAgfSxcbiAgICBdKTtcblxuICAgIE5hZ1N1cHByZXNzaW9ucy5hZGRSZXNvdXJjZVN1cHByZXNzaW9ucyhhTEJTZXJ2aWNlLmNsdXN0ZXIsIFtcbiAgICAgIHtcbiAgICAgICAgaWQ6IFwiQXdzU29sdXRpb25zLUVDUzRcIixcbiAgICAgICAgcmVhc29uOiBcIlRoaXMgaXMgYSBkZW1vIGNsdXN0ZXIuXCIsXG4gICAgICB9LFxuICAgIF0pO1xuXG4gICAgLy9Db2duaXRvIHJlc291cmNlc1xuICAgIC8vVE9ETzogQWxsb3cgdXNlcnMgdG8gcHJvdmlkZSB0aGVpciBvd24gdXNlciBwb29sXG4gICAgY29uc3QgdXNlclBvb2wgPSBuZXcgY29nbml0by5Vc2VyUG9vbCh0aGlzLCBcIlNvbmljVXNlclBvb2xcIiwge1xuICAgICAgZmVhdHVyZVBsYW46IGNvZ25pdG8uRmVhdHVyZVBsYW4uRVNTRU5USUFMUyxcbiAgICAgIC8vIEtlcHQgb24gc3RhY2sgZGVsZXRpb246IHRoZSBBZ2VudENvcmUgc3RhY2sgY2FuIHNoYXJlIHRoaXMgcG9vbC5cbiAgICAgIHJlbW92YWxQb2xpY3k6IGNkay5SZW1vdmFsUG9saWN5LlJFVEFJTixcbiAgICAgIHBhc3N3b3JkUG9saWN5OiB7XG4gICAgICAgIG1pbkxlbmd0aDogOCxcbiAgICAgICAgcmVxdWlyZURpZ2l0czogdHJ1ZSxcbiAgICAgICAgcmVxdWlyZUxvd2VyY2FzZTogdHJ1ZSxcbiAgICAgICAgcmVxdWlyZVN5bWJvbHM6IHRydWUsXG4gICAgICAgIHJlcXVpcmVVcHBlcmNhc2U6IHRydWUsXG4gICAgICB9LFxuICAgIH0pO1xuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zKHVzZXJQb29sLCBbXG4gICAgICB7XG4gICAgICAgIGlkOiBcIkF3c1NvbHV0aW9ucy1DT0cyXCIsXG4gICAgICAgIHJlYXNvbjogXCJUaGlzIGlzIGEgZGVtbyBhcHBsaWNhdGlvbi5cIixcbiAgICAgIH0sXG4gICAgICB7XG4gICAgICAgIGlkOiBcIkF3c1NvbHV0aW9ucy1DT0czXCIsXG4gICAgICAgIHJlYXNvbjogXCJUaGlzIGlzIGEgZGVtbyBhcHBsaWNhdGlvbi5cIixcbiAgICAgIH0sXG4gICAgXSk7XG5cbiAgICBjb25zdCB1c2VyUG9vbENsaWVudCA9IG5ldyBjb2duaXRvLlVzZXJQb29sQ2xpZW50KHRoaXMsIFwiQ2xpZW50XCIsIHtcbiAgICAgIHVzZXJQb29sLFxuICAgICAgLy8gUmVxdWlyZWQgbWluaW1hbCBjb25maWd1cmF0aW9uIGZvciB1c2Ugd2l0aCBhbiBFTEJcbiAgICAgIGdlbmVyYXRlU2VjcmV0OiB0cnVlLFxuICAgICAgYXV0aEZsb3dzOiB7XG4gICAgICAgIHVzZXJQYXNzd29yZDogdHJ1ZSxcbiAgICAgIH0sXG4gICAgICBvQXV0aDoge1xuICAgICAgICBmbG93czoge1xuICAgICAgICAgIGF1dGhvcml6YXRpb25Db2RlR3JhbnQ6IHRydWUsXG4gICAgICAgIH0sXG4gICAgICAgIHNjb3BlczogW2NvZ25pdG8uT0F1dGhTY29wZS5FTUFJTF0sXG4gICAgICAgIGNhbGxiYWNrVXJsczogW2BodHRwczovLyR7ZnFkbn0vb2F1dGgyL2lkcHJlc3BvbnNlYF0sXG4gICAgICB9LFxuICAgIH0pO1xuXG4gICAgY29uc3QgY2ZuQ2xpZW50ID0gdXNlclBvb2xDbGllbnQubm9kZVxuICAgICAgLmRlZmF1bHRDaGlsZCBhcyBjb2duaXRvLkNmblVzZXJQb29sQ2xpZW50O1xuICAgIGNmbkNsaWVudC5hZGRQcm9wZXJ0eU92ZXJyaWRlKFwiUmVmcmVzaFRva2VuVmFsaWRpdHlcIiwgNyk7XG4gICAgY2ZuQ2xpZW50LmFkZFByb3BlcnR5T3ZlcnJpZGUoXCJTdXBwb3J0ZWRJZGVudGl0eVByb3ZpZGVyc1wiLCBbXCJDT0dOSVRPXCJdKTtcblxuICAgIGNvbnN0IHVzZXJQb29sRG9tYWluID0gbmV3IGNvZ25pdG8uVXNlclBvb2xEb21haW4odGhpcywgXCJEb21haW5cIiwge1xuICAgICAgdXNlclBvb2wsXG4gICAgICBjb2duaXRvRG9tYWluOiB7XG4gICAgICAgIGRvbWFpblByZWZpeDogYCR7cHJvcHMuYXBpTmFtZX0tdXNlcnNgLFxuICAgICAgfSxcbiAgICB9KTtcblxuICAgIC8vQ29nbml0byByZXNvdXJjZXNcbiAgICAvL0FsbCByZXF1ZXN0cyB0byBiZSBhdXRoZW50aWNhdGVkIGJ5IENvZ25pdG9cbiAgICBhTEJTZXJ2aWNlLmxpc3RlbmVyLmFkZEFjdGlvbihcIm1hbmlmZXN0LWpzb25cIiwge1xuICAgICAgYWN0aW9uOiBMaXN0ZW5lckFjdGlvbi5mb3J3YXJkKFthTEJTZXJ2aWNlLnRhcmdldEdyb3VwXSksXG4gICAgICBjb25kaXRpb25zOiBbXG4gICAgICAgIExpc3RlbmVyQ29uZGl0aW9uLnBhdGhQYXR0ZXJucyhbXG4gICAgICAgICAgXCIvbWFuaWZlc3QuanNvblwiLFxuICAgICAgICAgIFwiL2ljb25zLypcIixcbiAgICAgICAgICBcIi9vYXV0aDIvKlwiLFxuICAgICAgICBdKSxcbiAgICAgIF0sXG4gICAgICBwcmlvcml0eTogMSxcbiAgICB9KTtcbiAgICBhTEJTZXJ2aWNlLmxpc3RlbmVyLmFkZEFjdGlvbihcImNvZ25pdG8tcnVsZVwiLCB7XG4gICAgICBhY3Rpb246IG5ldyBBdXRoZW50aWNhdGVDb2duaXRvQWN0aW9uKHtcbiAgICAgICAgdXNlclBvb2wsXG4gICAgICAgIHVzZXJQb29sQ2xpZW50LFxuICAgICAgICB1c2VyUG9vbERvbWFpbixcbiAgICAgICAgc2Vzc2lvblRpbWVvdXQ6IGNkay5EdXJhdGlvbi5kYXlzKDcpLFxuICAgICAgICBuZXh0OiBMaXN0ZW5lckFjdGlvbi5mb3J3YXJkKFthTEJTZXJ2aWNlLnRhcmdldEdyb3VwXSksXG4gICAgICAgIG9uVW5hdXRoZW50aWNhdGVkUmVxdWVzdDogVW5hdXRoZW50aWNhdGVkQWN0aW9uLkFVVEhFTlRJQ0FURSxcbiAgICAgIH0pLFxuICAgIH0pO1xuXG4gICAgbmV3IGNkay5DZm5PdXRwdXQodGhpcywgXCJVc2VyUG9vbFwiLCB7XG4gICAgICBkZXNjcmlwdGlvbjogXCJBbWF6b24gQ29nbml0byBVc2VyUG9vbCBVc2VyIG1hbmFnZW1lbnQgY29uc29sZVwiLFxuICAgICAgdmFsdWU6IGBodHRwczovL2NvbnNvbGUuYXdzLmFtYXpvbi5jb20vY29nbml0by92Mi9pZHAvdXNlci1wb29scy8ke3VzZXJQb29sLnVzZXJQb29sSWR9L3VzZXItbWFuYWdlbWVudC91c2Vyc2AsXG4gICAgfSk7XG5cbiAgICBuZXcgY2RrLkNmbk91dHB1dCh0aGlzLCBcIkFwcFVSTFwiLCB7XG4gICAgICBkZXNjcmlwdGlvbjogXCJBcHBsaWNhdGlvbiBVUkxcIixcbiAgICAgIHZhbHVlOiBgaHR0cHM6Ly8ke2ZxZG59YCxcbiAgICB9KTtcbiAgfVxufVxuIl19