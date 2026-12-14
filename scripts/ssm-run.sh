#!/usr/bin/env bash
# Roda comandos no servidor único pelo SSM (sem SSH) e mostra a saída.
# Uso: scripts/ssm-run.sh <instance-id> <arquivo-com-os-comandos> [descricao]
# O arquivo vira um script bash no servidor. Não coloque senhas nele: o histórico do SSM guarda o texto.
set -euo pipefail
ID="$1"
FILE="$2"
DESC="${3:-clinicveraz}"

B64=$(base64 -w0 "$FILE")
PARAMS=$(jq -nc --arg b "$B64" '{commands: ["echo \($b) | base64 -d > /tmp/clinic-cmd.sh", "bash /tmp/clinic-cmd.sh; RC=$?; rm -f /tmp/clinic-cmd.sh; exit $RC"], executionTimeout: ["1800"]}')
CMD=$(aws ssm send-command --instance-ids "$ID" --document-name AWS-RunShellScript --comment "${DESC:0:100}" \
  --parameters "$PARAMS" --timeout-seconds 600 --query Command.CommandId --output text)
echo "Comando SSM: $CMD"

STATUS=Pending
for _ in $(seq 1 240); do
  sleep 5
  STATUS=$(aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query Status --output text 2>/dev/null || echo Pending)
  case "$STATUS" in Pending | InProgress | Delayed) continue ;; *) break ;; esac
done
aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query StandardOutputContent --output text || true
ERR=$(aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query StandardErrorContent --output text || true)
[ -n "$ERR" ] && [ "$ERR" != "None" ] && { echo "--- erros:"; echo "$ERR"; }
echo "Status: $STATUS"
[ "$STATUS" = "Success" ]
