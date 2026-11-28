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
            removalPolicy: cdk.RemovalPolicy.DESTROY,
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiYmFja2VuZC1zdGFjay5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbImJhY2tlbmQtc3RhY2sudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7O0FBQUEsbUNBQW1DO0FBRW5DLG1FQUFxRjtBQUNyRixpREFBMEU7QUFDMUUsdUZBS2dEO0FBQ2hELCtEQUF3RTtBQUN4RSxtREFBbUQ7QUFDbkQsbURBQW1EO0FBQ25ELDJDQUEyQztBQUMzQywyQ0FBMkM7QUFDM0MsNkJBQTZCO0FBQzdCLHVHQUEyRjtBQUUzRixpREFBOEU7QUFDOUUsaUNBQWlDO0FBQ2pDLDJCQUFrQztBQUNsQyxxQ0FBMEM7QUFRMUMsTUFBYSxpQkFBa0IsU0FBUSxHQUFHLENBQUMsS0FBSztJQUM5QyxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLEtBQWlCO1FBQ3pELEtBQUssQ0FBQyxLQUFLLEVBQUUsRUFBRSxFQUFFLEtBQUssQ0FBQyxDQUFDO1FBQ3hCLE1BQU0sSUFBSSxHQUFHLEdBQUcsS0FBSyxDQUFDLE9BQU8sSUFBSSxLQUFLLENBQUMsVUFBVSxFQUFFLENBQUM7UUFFcEQsTUFBTSxZQUFZLEdBQUcsT0FBTyxDQUFDLFVBQVUsQ0FBQyxVQUFVLENBQUMsSUFBSSxFQUFFLGFBQWEsRUFBRTtZQUN0RSxVQUFVLEVBQUUsS0FBSyxDQUFDLFVBQVU7U0FDN0IsQ0FBQyxDQUFDO1FBRUgsTUFBTSxTQUFTLEdBQUcsSUFBSSxpQ0FBZ0IsQ0FBQyxJQUFJLEVBQUUsb0JBQW9CLEVBQUU7WUFDakUsU0FBUyxFQUFFLElBQUksQ0FBQyxJQUFJLENBQUMsU0FBUyxFQUFFLElBQUksRUFBRSxRQUFRLENBQUM7WUFDL0MsUUFBUSxFQUFFLHlCQUFRLENBQUMsV0FBVztTQUMvQixDQUFDLENBQUM7UUFFSCxNQUFNLGVBQWUsR0FBRyxJQUFJLGNBQUksQ0FBQyxJQUFJLEVBQUUsaUJBQWlCLEVBQUU7WUFDeEQsU0FBUyxFQUFFLElBQUksMEJBQWdCLENBQUMseUJBQXlCLENBQUM7U0FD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QUU7WUFDbEMsV0FBVyxFQUFFLGlEQUFpRDtZQUM5RCxLQUFLLEVBQUUsNERBQTRELFFBQVEsQ0FBQyxVQUFVLHdCQUF3QjtTQUMvRyxDQUFDLENBQUM7UUFFSCxJQUFJLEdBQUcsQ0FBQyxTQUFTLENBQUMsSUFBSSxFQUFFLFFBQVEsRUFBRTtZQUNoQyxXQUFXLEVBQUUsaUJBQWlCO1lBQzlCLEtBQUssRUFBRSxXQUFXLElBQUksRUFBRTtTQUN6QixDQUFDLENBQUM7SUFDTCxDQUFDO0NBQ0Y7QUEzUkQsOENBMlJDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0ICogYXMgY2RrIGZyb20gXCJhd3MtY2RrLWxpYlwiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcbmltcG9ydCB7IEFwcGxpY2F0aW9uTG9hZEJhbGFuY2VkRmFyZ2F0ZVNlcnZpY2UgfSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWVjcy1wYXR0ZXJuc1wiO1xuaW1wb3J0IHsgQ29udGFpbmVySW1hZ2UsIFNlY3JldCBhcyBFY3NTZWNyZXQgfSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWVjc1wiO1xuaW1wb3J0IHtcbiAgQXBwbGljYXRpb25Qcm90b2NvbCxcbiAgTGlzdGVuZXJBY3Rpb24sXG4gIExpc3RlbmVyQ29uZGl0aW9uLFxuICBVbmF1dGhlbnRpY2F0ZWRBY3Rpb24sXG59IGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtZWxhc3RpY2xvYWRiYWxhbmNpbmd2MlwiO1xuaW1wb3J0IHsgRG9ja2VySW1hZ2VBc3NldCwgUGxhdGZvcm0gfSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWVjci1hc3NldHNcIjtcbmltcG9ydCAqIGFzIGNvZ25pdG8gZnJvbSBcImF3cy1jZGstbGliL2F3cy1jb2duaXRvXCI7XG5pbXBvcnQgKiBhcyByb3V0ZTUzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtcm91dGU1M1wiO1xuaW1wb3J0ICogYXMgZWMyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtZWMyXCI7XG5pbXBvcnQgKiBhcyBzc20gZnJvbSBcImF3cy1jZGstbGliL2F3cy1zc21cIjtcbmltcG9ydCAqIGFzIHBhdGggZnJvbSBcInBhdGhcIjtcbmltcG9ydCB7IEF1dGhlbnRpY2F0ZUNvZ25pdG9BY3Rpb24gfSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWVsYXN0aWNsb2FkYmFsYW5jaW5ndjItYWN0aW9uc1wiO1xuXG5pbXBvcnQgeyBSb2xlLCBTZXJ2aWNlUHJpbmNpcGFsLCBQb2xpY3lTdGF0ZW1lbnQgfSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWlhbVwiO1xuaW1wb3J0ICogYXMgZG90ZW52IGZyb20gXCJkb3RlbnZcIjtcbmltcG9ydCB7IHJlYWRGaWxlU3luYyB9IGZyb20gXCJmc1wiO1xuaW1wb3J0IHsgTmFnU3VwcHJlc3Npb25zIH0gZnJvbSBcImNkay1uYWdcIjtcblxuZXhwb3J0IGludGVyZmFjZSBTdGFja1Byb3BzIGV4dGVuZHMgY2RrLlN0YWNrUHJvcHMge1xuICBkb21haW5OYW1lOiBzdHJpbmc7XG4gIGFwaU5hbWU6IHN0cmluZztcbiAgYWNjZXNzTG9nZ2luZz86IGJvb2xlYW47XG59XG5cbmV4cG9ydCBjbGFzcyBTb25pY0JhY2tlbmRTdGFjayBleHRlbmRzIGNkay5TdGFjayB7XG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBTdGFja1Byb3BzKSB7XG4gICAgc3VwZXIoc2NvcGUsIGlkLCBwcm9wcyk7XG4gICAgY29uc3QgZnFkbiA9IGAke3Byb3BzLmFwaU5hbWV9LiR7cHJvcHMuZG9tYWluTmFtZX1gO1xuXG4gICAgY29uc3QgaG9zdGVkWm9uZUlkID0gcm91dGU1My5Ib3N0ZWRab25lLmZyb21Mb29rdXAodGhpcywgXCJob3N0ZWQtem9uZVwiLCB7XG4gICAgICBkb21haW5OYW1lOiBwcm9wcy5kb21haW5OYW1lLFxuICAgIH0pO1xuXG4gICAgY29uc3QgY29udGFpbmVyID0gbmV3IERvY2tlckltYWdlQXNzZXQodGhpcywgXCJzb25pYy1zZXJ2ZXItaW1hZ2VcIiwge1xuICAgICAgZGlyZWN0b3J5OiBwYXRoLmpvaW4oX19kaXJuYW1lLCBcIi4uXCIsIFwiZG9ja2VyXCIpLFxuICAgICAgcGxhdGZvcm06IFBsYXRmb3JtLkxJTlVYX0FNRDY0LFxuICAgIH0pO1xuXG4gICAgY29uc3Qgc29uaWNTZXJ2ZXJSb2xlID0gbmV3IFJvbGUodGhpcywgXCJzb25pY1NlcnZlclJvbGVcIiwge1xuICAgICAgYXNzdW1lZEJ5OiBuZXcgU2VydmljZVByaW5jaXBhbChcImVjcy10YXNrcy5hbWF6b25hd3MuY29tXCIpLFxuICAgIH0pO1xuXG4gICAgc29uaWNTZXJ2ZXJSb2xlLmFkZFRvUG9saWN5KFxuICAgICAgbmV3IGNkay5hd3NfaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgIGFjdGlvbnM6IFtcbiAgICAgICAgICBcImJlZHJvY2s6SW52b2tlTW9kZWxcIixcbiAgICAgICAgICBcImJlZHJvY2s6SW52b2tlTW9kZWxXaXRoUmVzcG9uc2VTdHJlYW1cIixcbiAgICAgICAgICBcImJlZHJvY2s6SW52b2tlTW9kZWxXaXRoQmlkaXJlY3Rpb25hbFN0cmVhbVwiLFxuICAgICAgICBdLFxuICAgICAgICByZXNvdXJjZXM6IFtcbiAgICAgICAgICBgYXJuOmF3czpiZWRyb2NrOiR7dGhpcy5yZWdpb259Ojpmb3VuZGF0aW9uLW1vZGVsL2FtYXpvbi5ub3ZhLTItNS1zb25pY2AsXG4gICAgICAgIF0sXG4gICAgICB9KVxuICAgICk7XG5cbiAgICAvLyBBZGQgUGFyYW1ldGVyIFN0b3JlIHBlcm1pc3Npb25zIGZvciBNQ1AgdG9vbCBjb25maWd1cmF0aW9uXG4gICAgc29uaWNTZXJ2ZXJSb2xlLmFkZFRvUG9saWN5KFxuICAgICAgbmV3IFBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgIGFjdGlvbnM6IFtcbiAgICAgICAgICBcInNzbTpHZXRQYXJhbWV0ZXJcIixcbiAgICAgICAgICBcInNzbTpHZXRQYXJhbWV0ZXJzXCIsXG4gICAgICAgICAgXCJzc206UHV0UGFyYW1ldGVyXCIsXG4gICAgICAgICAgXCJzc206RGVsZXRlUGFyYW1ldGVyXCIsXG4gICAgICAgICAgXCJzc206RGVzY3JpYmVQYXJhbWV0ZXJzXCIsXG4gICAgICAgIF0sXG4gICAgICAgIHJlc291cmNlczogW1xuICAgICAgICAgIGBhcm46YXdzOnNzbToke3RoaXMucmVnaW9ufToke3RoaXMuYWNjb3VudH06cGFyYW1ldGVyLyR7cHJvcHMuYXBpTmFtZX0vbWNwLypgLFxuICAgICAgICBdLFxuICAgICAgfSlcbiAgICApO1xuXG4gICAgLy8gQWRkIEtNUyBwZXJtaXNzaW9ucyBmb3IgU2VjdXJlU3RyaW5nIGRlY3J5cHRpb24vZW5jcnlwdGlvblxuICAgIHNvbmljU2VydmVyUm9sZS5hZGRUb1BvbGljeShcbiAgICAgIG5ldyBQb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICBhY3Rpb25zOiBbXCJrbXM6RGVjcnlwdFwiLCBcImttczpFbmNyeXB0XCIsIFwia21zOkRlc2NyaWJlS2V5XCJdLFxuICAgICAgICByZXNvdXJjZXM6IFtcIipcIl0sXG4gICAgICAgIGNvbmRpdGlvbnM6IHtcbiAgICAgICAgICBTdHJpbmdFcXVhbHM6IHtcbiAgICAgICAgICAgIFwia21zOlZpYVNlcnZpY2VcIjogYHNzbS4ke3RoaXMucmVnaW9ufS5hbWF6b25hd3MuY29tYCxcbiAgICAgICAgICB9LFxuICAgICAgICB9LFxuICAgICAgfSlcbiAgICApO1xuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zQnlQYXRoKFxuICAgICAgdGhpcyxcbiAgICAgIFwiL1NvbmljQmFja2VuZFN0YWNrL3NvbmljU2VydmVyUm9sZS9EZWZhdWx0UG9saWN5L1Jlc291cmNlXCIsXG4gICAgICBbXG4gICAgICAgIHtcbiAgICAgICAgICBpZDogXCJBd3NTb2x1dGlvbnMtSUFNNVwiLFxuICAgICAgICAgIHJlYXNvbjogXCJObyB3aWxkY2FyZFwiLFxuICAgICAgICB9LFxuICAgICAgXVxuICAgICk7XG5cbiAgICAvLyBDcmVhdGUgcGFyYW1ldGVycyBpbiBQYXJhbWV0ZXIgU3RvcmUgd2l0aCBlbnZpcm9ubWVudCB2YXJpYWJsZXMgZnJvbSAuZW52IGZpbGVcbiAgICBjb25zdCBlbnZWYXJzID0gZG90ZW52LnBhcnNlKHJlYWRGaWxlU3luYyhcIi4uL2FwaS8uZW52XCIpLnRvU3RyaW5nKFwidXRmOFwiKSk7XG4gICAgY29uc3QgcGFyYW1ldGVyczogUmVjb3JkPHN0cmluZywgc3NtLlN0cmluZ1BhcmFtZXRlcj4gPSB7fTtcblxuICAgIC8vIENyZWF0ZSBTU00gcGFyYW1ldGVycyBmb3IgZWFjaCBlbnZpcm9ubWVudCB2YXJpYWJsZVxuICAgIE9iamVjdC5lbnRyaWVzKGVudlZhcnMpLmZvckVhY2goKFtrZXksIHZhbHVlXSkgPT4ge1xuICAgICAgcGFyYW1ldGVyc1trZXldID0gbmV3IHNzbS5TdHJpbmdQYXJhbWV0ZXIodGhpcywgYEFwcEVudlZhci0ke2tleX1gLCB7XG4gICAgICAgIHBhcmFtZXRlck5hbWU6IGAvJHtwcm9wcy5hcGlOYW1lfS9lbnYvJHtrZXl9YCxcbiAgICAgICAgc3RyaW5nVmFsdWU6IHZhbHVlLFxuICAgICAgICBkZXNjcmlwdGlvbjogYEVudmlyb25tZW50IHZhcmlhYmxlICR7a2V5fSBmb3IgJHtwcm9wcy5hcGlOYW1lfWAsXG4gICAgICAgIHRpZXI6IHNzbS5QYXJhbWV0ZXJUaWVyLlNUQU5EQVJELFxuICAgICAgfSk7XG4gICAgfSk7XG5cbiAgICBwYXJhbWV0ZXJzW1wiQVBJX05BTUVcIl0gPSBuZXcgc3NtLlN0cmluZ1BhcmFtZXRlcihcbiAgICAgIHRoaXMsXG4gICAgICBgQXBwRW52VmFyLUFQSV9OQU1FYCxcbiAgICAgIHtcbiAgICAgICAgcGFyYW1ldGVyTmFtZTogYC8ke3Byb3BzLmFwaU5hbWV9L2Vudi9BUElfTkFNRWAsXG4gICAgICAgIHN0cmluZ1ZhbHVlOiBwcm9wcy5hcGlOYW1lLFxuICAgICAgICBkZXNjcmlwdGlvbjogYEVudmlyb25tZW50IHZhcmlhYmxlIEFQSV9OQU1FIGZvciAke3Byb3BzLmFwaU5hbWV9YCxcbiAgICAgICAgdGllcjogc3NtLlBhcmFtZXRlclRpZXIuU1RBTkRBUkQsXG4gICAgICB9XG4gICAgKTtcblxuICAgIC8vIEdyYW50IHRoZSB0YXNrIHJvbGUgcGVybWlzc2lvbiB0byByZWFkIHRoZSBwYXJhbWV0ZXJzXG4gICAgc29uaWNTZXJ2ZXJSb2xlLmFkZFRvUG9saWN5KFxuICAgICAgbmV3IFBvbGljeVN0YXRlbWVudCh7XG4gICAgICAgIGFjdGlvbnM6IFtcInNzbTpHZXRQYXJhbWV0ZXJzXCIsIFwic3NtOkdldFBhcmFtZXRlclwiXSxcbiAgICAgICAgcmVzb3VyY2VzOiBPYmplY3QudmFsdWVzKHBhcmFtZXRlcnMpLm1hcCgocGFyYW0pID0+IHBhcmFtLnBhcmFtZXRlckFybiksXG4gICAgICB9KVxuICAgICk7XG5cbiAgICBjb25zdCBhTEJTZXJ2aWNlID0gbmV3IEFwcGxpY2F0aW9uTG9hZEJhbGFuY2VkRmFyZ2F0ZVNlcnZpY2UodGhpcywgXCJ0Z1wiLCB7XG4gICAgICBhc3NpZ25QdWJsaWNJcDogZmFsc2UsXG4gICAgICBkZXNpcmVkQ291bnQ6IDEsXG4gICAgICBkb21haW5OYW1lOiBmcWRuLFxuICAgICAgZG9tYWluWm9uZTogaG9zdGVkWm9uZUlkLFxuICAgICAgcHJvdG9jb2w6IEFwcGxpY2F0aW9uUHJvdG9jb2wuSFRUUFMsXG4gICAgICByZWRpcmVjdEhUVFA6IGZhbHNlLFxuICAgICAgdGFza0ltYWdlT3B0aW9uczoge1xuICAgICAgICBpbWFnZTogQ29udGFpbmVySW1hZ2UuZnJvbURvY2tlckltYWdlQXNzZXQoY29udGFpbmVyKSxcbiAgICAgICAgY29udGFpbmVyUG9ydDogMzAwMCxcbiAgICAgICAgdGFza1JvbGU6IHNvbmljU2VydmVyUm9sZSxcbiAgICAgICAgc2VjcmV0czogT2JqZWN0LmVudHJpZXMocGFyYW1ldGVycykucmVkdWNlKFxuICAgICAgICAgIChhY2MsIFtrZXksIHBhcmFtXSkgPT4ge1xuICAgICAgICAgICAgYWNjW2tleV0gPSBFY3NTZWNyZXQuZnJvbVNzbVBhcmFtZXRlcihwYXJhbSk7XG4gICAgICAgICAgICByZXR1cm4gYWNjO1xuICAgICAgICAgIH0sXG4gICAgICAgICAge30gYXMgUmVjb3JkPHN0cmluZywgRWNzU2VjcmV0PlxuICAgICAgICApLFxuICAgICAgfSxcbiAgICAgIGNwdTogMTAyNCxcbiAgICAgIG1lbW9yeUxpbWl0TWlCOiAyMDQ4LFxuICAgICAgZW5hYmxlRXhlY3V0ZUNvbW1hbmQ6IHRydWUsXG4gICAgfSk7XG5cbiAgICBOYWdTdXBwcmVzc2lvbnMuYWRkUmVzb3VyY2VTdXBwcmVzc2lvbnNCeVBhdGgoXG4gICAgICB0aGlzLFxuICAgICAgXCIvU29uaWNCYWNrZW5kU3RhY2svdGcvVGFza0RlZi9FeGVjdXRpb25Sb2xlL0RlZmF1bHRQb2xpY3kvUmVzb3VyY2VcIixcbiAgICAgIFtcbiAgICAgICAge1xuICAgICAgICAgIGlkOiBcIkF3c1NvbHV0aW9ucy1JQU01XCIsXG4gICAgICAgICAgcmVhc29uOiBcIlRoaXMgaXMgdGhlIGRlZmF1bHQgcm9sZVwiLFxuICAgICAgICB9LFxuICAgICAgXVxuICAgICk7XG5cbiAgICAvL1RoaXMgY2FuIGJlIGZ1cnRoZXIgcmVzdHJpY3RlZCB0byBhbGxvdyBlZ3Jlc3MgZnJvbSBMQiAtPiBhIHNlY3VyaXR5IGdyb3VwIHRoYXQgY29udHJvbHMgYWNjZXNzXG4gICAgLy9Gb3Igbm93IHdlJ3JlIGFsbG93aW5nIG91dGJvdW5kIDQ0MyB0byBhbnl3aGVyZSBzbyB0aGF0IHRoZSBMQiBjYW4gcmVhY2ggQ29nbml0byB0byB2ZXJpZnkgdG9rZW5zXG4gICAgYUxCU2VydmljZS5sb2FkQmFsYW5jZXIuY29ubmVjdGlvbnMuYWxsb3dUb0FueUlwdjQoXG4gICAgICBlYzIuUG9ydC50Y3AoNDQzKSxcbiAgICAgIFwiQWxsb3cgQUxCIHRvIHJlYWNoIENvZ25pdG8gdG8gdmVyaWZ5IHRva2Vuc1wiXG4gICAgKTtcblxuICAgIGFMQlNlcnZpY2UubG9hZEJhbGFuY2VyLmNvbm5lY3Rpb25zLmFsbG93RnJvbUFueUlwdjQoXG4gICAgICBlYzIuUG9ydC50Y3AoNDQzKSxcbiAgICAgIFwiQWxsb3cgYWNjZXNzIHRvIHRoZSBsb2FkIGJhbGFuY2VyXCJcbiAgICApO1xuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zQnlQYXRoKFxuICAgICAgdGhpcyxcbiAgICAgIFwiL1NvbmljQmFja2VuZFN0YWNrL3RnL0xCL1NlY3VyaXR5R3JvdXAvUmVzb3VyY2VcIixcbiAgICAgIFtcbiAgICAgICAge1xuICAgICAgICAgIGlkOiBcIkF3c1NvbHV0aW9ucy1FQzIzXCIsXG4gICAgICAgICAgcmVhc29uOlxuICAgICAgICAgICAgXCJUaGlzIGlzIGEgcHVibGljLWZhY2luZyBsb2FkIGJhbGFuY2VyIHRoYXQgbmVlZHMgdG8gYmUgYWNjZXNzaWJsZSBvbiBIVFRQUyBwb3J0IDQ0M1wiLFxuICAgICAgICB9LFxuICAgICAgXVxuICAgICk7XG5cbiAgICBOYWdTdXBwcmVzc2lvbnMuYWRkUmVzb3VyY2VTdXBwcmVzc2lvbnMoYUxCU2VydmljZS5sb2FkQmFsYW5jZXIsIFtcbiAgICAgIHtcbiAgICAgICAgaWQ6IFwiQXdzU29sdXRpb25zLUVMQjJcIixcbiAgICAgICAgcmVhc29uOiBcIlRoaXMgaXMgYSBsb2FkIGJhbGFuY2VyIGZvciBhIGRlbW8uXCIsXG4gICAgICB9LFxuICAgIF0pO1xuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zKGFMQlNlcnZpY2UuY2x1c3Rlci52cGMsIFtcbiAgICAgIHsgaWQ6IFwiQXdzU29sdXRpb25zLVZQQzdcIiwgcmVhc29uOiBcIlRoaXMgaXMgYSBkZW1vIFZQQ1wiIH0sXG4gICAgXSk7XG5cbiAgICBhTEJTZXJ2aWNlLnRhcmdldEdyb3VwLmNvbmZpZ3VyZUhlYWx0aENoZWNrKHtcbiAgICAgIHBhdGg6IFwiL2hlYWx0aFwiLFxuICAgICAgaGVhbHRoeUh0dHBDb2RlczogXCIyMDBcIixcbiAgICB9KTtcblxuICAgIC8vIEVuYWJsZSBDb250YWluZXIgSW5zaWdodHMgZm9yIHRoZSBjbHVzdGVyXG4gICAgY29uc3QgY2ZuQ2x1c3RlciA9IGFMQlNlcnZpY2UuY2x1c3Rlci5ub2RlXG4gICAgICAuZGVmYXVsdENoaWxkIGFzIGNkay5hd3NfZWNzLkNmbkNsdXN0ZXI7XG4gICAgY2ZuQ2x1c3Rlci5hZGRQcm9wZXJ0eU92ZXJyaWRlKFwiQ2x1c3RlclNldHRpbmdzXCIsIFtcbiAgICAgIHtcbiAgICAgICAgTmFtZTogXCJjb250YWluZXJJbnNpZ2h0c1wiLFxuICAgICAgICBWYWx1ZTogXCJlbmFibGVkXCIsXG4gICAgICB9LFxuICAgIF0pO1xuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zKGFMQlNlcnZpY2UuY2x1c3RlciwgW1xuICAgICAge1xuICAgICAgICBpZDogXCJBd3NTb2x1dGlvbnMtRUNTNFwiLFxuICAgICAgICByZWFzb246IFwiVGhpcyBpcyBhIGRlbW8gY2x1c3Rlci5cIixcbiAgICAgIH0sXG4gICAgXSk7XG5cbiAgICAvL0NvZ25pdG8gcmVzb3VyY2VzXG4gICAgLy9UT0RPOiBBbGxvdyB1c2VycyB0byBwcm92aWRlIHRoZWlyIG93biB1c2VyIHBvb2xcbiAgICBjb25zdCB1c2VyUG9vbCA9IG5ldyBjb2duaXRvLlVzZXJQb29sKHRoaXMsIFwiU29uaWNVc2VyUG9vbFwiLCB7XG4gICAgICBmZWF0dXJlUGxhbjogY29nbml0by5GZWF0dXJlUGxhbi5FU1NFTlRJQUxTLFxuICAgICAgcmVtb3ZhbFBvbGljeTogY2RrLlJlbW92YWxQb2xpY3kuREVTVFJPWSxcbiAgICAgIHBhc3N3b3JkUG9saWN5OiB7XG4gICAgICAgIG1pbkxlbmd0aDogOCxcbiAgICAgICAgcmVxdWlyZURpZ2l0czogdHJ1ZSxcbiAgICAgICAgcmVxdWlyZUxvd2VyY2FzZTogdHJ1ZSxcbiAgICAgICAgcmVxdWlyZVN5bWJvbHM6IHRydWUsXG4gICAgICAgIHJlcXVpcmVVcHBlcmNhc2U6IHRydWUsXG4gICAgICB9LFxuICAgIH0pO1xuXG4gICAgTmFnU3VwcHJlc3Npb25zLmFkZFJlc291cmNlU3VwcHJlc3Npb25zKHVzZXJQb29sLCBbXG4gICAgICB7XG4gICAgICAgIGlkOiBcIkF3c1NvbHV0aW9ucy1DT0cyXCIsXG4gICAgICAgIHJlYXNvbjogXCJUaGlzIGlzIGEgZGVtbyBhcHBsaWNhdGlvbi5cIixcbiAgICAgIH0sXG4gICAgICB7XG4gICAgICAgIGlkOiBcIkF3c1NvbHV0aW9ucy1DT0czXCIsXG4gICAgICAgIHJlYXNvbjogXCJUaGlzIGlzIGEgZGVtbyBhcHBsaWNhdGlvbi5cIixcbiAgICAgIH0sXG4gICAgXSk7XG5cbiAgICBjb25zdCB1c2VyUG9vbENsaWVudCA9IG5ldyBjb2duaXRvLlVzZXJQb29sQ2xpZW50KHRoaXMsIFwiQ2xpZW50XCIsIHtcbiAgICAgIHVzZXJQb29sLFxuICAgICAgLy8gUmVxdWlyZWQgbWluaW1hbCBjb25maWd1cmF0aW9uIGZvciB1c2Ugd2l0aCBhbiBFTEJcbiAgICAgIGdlbmVyYXRlU2VjcmV0OiB0cnVlLFxuICAgICAgYXV0aEZsb3dzOiB7XG4gICAgICAgIHVzZXJQYXNzd29yZDogdHJ1ZSxcbiAgICAgIH0sXG4gICAgICBvQXV0aDoge1xuICAgICAgICBmbG93czoge1xuICAgICAgICAgIGF1dGhvcml6YXRpb25Db2RlR3JhbnQ6IHRydWUsXG4gICAgICAgIH0sXG4gICAgICAgIHNjb3BlczogW2NvZ25pdG8uT0F1dGhTY29wZS5FTUFJTF0sXG4gICAgICAgIGNhbGxiYWNrVXJsczogW2BodHRwczovLyR7ZnFkbn0vb2F1dGgyL2lkcHJlc3BvbnNlYF0sXG4gICAgICB9LFxuICAgIH0pO1xuXG4gICAgY29uc3QgY2ZuQ2xpZW50ID0gdXNlclBvb2xDbGllbnQubm9kZVxuICAgICAgLmRlZmF1bHRDaGlsZCBhcyBjb2duaXRvLkNmblVzZXJQb29sQ2xpZW50O1xuICAgIGNmbkNsaWVudC5hZGRQcm9wZXJ0eU92ZXJyaWRlKFwiUmVmcmVzaFRva2VuVmFsaWRpdHlcIiwgNyk7XG4gICAgY2ZuQ2xpZW50LmFkZFByb3BlcnR5T3ZlcnJpZGUoXCJTdXBwb3J0ZWRJZGVudGl0eVByb3ZpZGVyc1wiLCBbXCJDT0dOSVRPXCJdKTtcblxuICAgIGNvbnN0IHVzZXJQb29sRG9tYWluID0gbmV3IGNvZ25pdG8uVXNlclBvb2xEb21haW4odGhpcywgXCJEb21haW5cIiwge1xuICAgICAgdXNlclBvb2wsXG4gICAgICBjb2duaXRvRG9tYWluOiB7XG4gICAgICAgIGRvbWFpblByZWZpeDogYCR7cHJvcHMuYXBpTmFtZX0tdXNlcnNgLFxuICAgICAgfSxcbiAgICB9KTtcblxuICAgIC8vQ29nbml0byByZXNvdXJjZXNcbiAgICAvL0FsbCByZXF1ZXN0cyB0byBiZSBhdXRoZW50aWNhdGVkIGJ5IENvZ25pdG9cbiAgICBhTEJTZXJ2aWNlLmxpc3RlbmVyLmFkZEFjdGlvbihcIm1hbmlmZXN0LWpzb25cIiwge1xuICAgICAgYWN0aW9uOiBMaXN0ZW5lckFjdGlvbi5mb3J3YXJkKFthTEJTZXJ2aWNlLnRhcmdldEdyb3VwXSksXG4gICAgICBjb25kaXRpb25zOiBbXG4gICAgICAgIExpc3RlbmVyQ29uZGl0aW9uLnBhdGhQYXR0ZXJucyhbXG4gICAgICAgICAgXCIvbWFuaWZlc3QuanNvblwiLFxuICAgICAgICAgIFwiL2ljb25zLypcIixcbiAgICAgICAgICBcIi9vYXV0aDIvKlwiLFxuICAgICAgICBdKSxcbiAgICAgIF0sXG4gICAgICBwcmlvcml0eTogMSxcbiAgICB9KTtcbiAgICBhTEJTZXJ2aWNlLmxpc3RlbmVyLmFkZEFjdGlvbihcImNvZ25pdG8tcnVsZVwiLCB7XG4gICAgICBhY3Rpb246IG5ldyBBdXRoZW50aWNhdGVDb2duaXRvQWN0aW9uKHtcbiAgICAgICAgdXNlclBvb2wsXG4gICAgICAgIHVzZXJQb29sQ2xpZW50LFxuICAgICAgICB1c2VyUG9vbERvbWFpbixcbiAgICAgICAgc2Vzc2lvblRpbWVvdXQ6IGNkay5EdXJhdGlvbi5kYXlzKDcpLFxuICAgICAgICBuZXh0OiBMaXN0ZW5lckFjdGlvbi5mb3J3YXJkKFthTEJTZXJ2aWNlLnRhcmdldEdyb3VwXSksXG4gICAgICAgIG9uVW5hdXRoZW50aWNhdGVkUmVxdWVzdDogVW5hdXRoZW50aWNhdGVkQWN0aW9uLkFVVEhFTlRJQ0FURSxcbiAgICAgIH0pLFxuICAgIH0pO1xuXG4gICAgbmV3IGNkay5DZm5PdXRwdXQodGhpcywgXCJVc2VyUG9vbFwiLCB7XG4gICAgICBkZXNjcmlwdGlvbjogXCJBbWF6b24gQ29nbml0byBVc2VyUG9vbCBVc2VyIG1hbmFnZW1lbnQgY29uc29sZVwiLFxuICAgICAgdmFsdWU6IGBodHRwczovL2NvbnNvbGUuYXdzLmFtYXpvbi5jb20vY29nbml0by92Mi9pZHAvdXNlci1wb29scy8ke3VzZXJQb29sLnVzZXJQb29sSWR9L3VzZXItbWFuYWdlbWVudC91c2Vyc2AsXG4gICAgfSk7XG5cbiAgICBuZXcgY2RrLkNmbk91dHB1dCh0aGlzLCBcIkFwcFVSTFwiLCB7XG4gICAgICBkZXNjcmlwdGlvbjogXCJBcHBsaWNhdGlvbiBVUkxcIixcbiAgICAgIHZhbHVlOiBgaHR0cHM6Ly8ke2ZxZG59YCxcbiAgICB9KTtcbiAgfVxufVxuIl19