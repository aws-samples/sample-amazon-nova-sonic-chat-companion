#!/usr/bin/env bash
# Copies the third-party API keys from packages/api/.env into the AgentCore
# stack's Secrets Manager secret. Values are piped to the AWS CLI and never printed.
#
#   scripts/put-app-secret.sh [stack-name]   (default: SonicAgentCoreStack)
set -euo pipefail
cd "$(dirname "$0")/.."
STACK="${1:-SonicAgentCoreStack}"
ENV_FILE="../api/.env"
[[ -f "$ENV_FILE" ]] || { echo "Missing $ENV_FILE" >&2; exit 1; }

SECRET_ARN=$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='AppSecretArn'].OutputValue" --output text)
[[ -n "$SECRET_ARN" && "$SECRET_ARN" != "None" ]] || { echo "No AppSecretArn output on $STACK" >&2; exit 1; }

python3 -I - "$ENV_FILE" <<'PY' | aws secretsmanager put-secret-value --secret-id "$SECRET_ARN" --secret-string file:///dev/stdin --query VersionId --output text
import json, sys
values = {}
for line in open(sys.argv[1], encoding="utf-8"):
    line = line.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    key, _, value = line.partition("=")
    key, value = key.strip().removeprefix("export ").strip(), value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    if value:
        values[key] = value
print(json.dumps(values), end="")
print(f"Stored {len(values)} settings: {', '.join(sorted(values))}", file=sys.stderr)
PY
