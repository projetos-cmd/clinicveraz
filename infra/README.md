# Infraestrutura AWS

## Passo 0 — bootstrap (uma vez, feito pelo dono da conta)

Cria o acesso do GitHub à AWS **sem chave de acesso** (OIDC) e um alerta de custo mensal.

1. Entre no console da AWS com a região **América do Sul (São Paulo) sa-east-1** selecionada.
2. Abra **CloudFormation → Criar pilha → Com novos recursos**.
3. Escolha **Fazer upload de um arquivo de modelo** e envie `infra/bootstrap-github-oidc.yaml`.
4. Nome da pilha: `clinicveraz-bootstrap`. Preencha `AlertEmail`; os demais podem ficar no padrão.
5. Na última tela, marque a caixa que reconhece a criação de recursos IAM e clique em **Enviar**.
6. Quando o status for `CREATE_COMPLETE`, abra **Saídas** e copie `DeployRoleArn`.
7. No GitHub: **Settings → Secrets and variables → Actions → Variables → New repository variable**
   - Nome: `AWS_DEPLOY_ROLE_ARN`
   - Valor: o ARN copiado (não é segredo; é só o endereço do papel).

O papel criado só pode ser assumido pelo GitHub Actions deste repositório, na branch `main`
ou nos ambientes `staging`/`production`. Ele cria a infraestrutura da aplicação, mas não
administra usuários nem consegue alterar o próprio acesso.

## Atualizar a pilha de bootstrap

Quando `infra/bootstrap-github-oidc.yaml` mudar: CloudFormation → pilha `clinicveraz-bootstrap` →
**Atualizar pilha** → **Substituir o modelo existente** → upload do arquivo novo → manter os
parâmetros → marcar a caixa do IAM → **Enviar**. O papel de publicação não consegue alterar a si
mesmo, então essa atualização é sempre manual, feita pelo dono da conta.

## Ambientes

| Pilha | Modelo | O que tem |
| --- | --- | --- |
| `clinicveraz-staging-base` | `infra/base.yaml` | Repositório de imagens (ECR) |
| `clinicveraz-staging` | `infra/app.yaml` | Rede, Postgres (RDS t4g.micro), API (ECS Fargate), balanceador |

Publicação: `.github/workflows/deploy-staging.yml` roda sozinho depois que o CI passa na `main`
(ou à mão em Actions → Deploy staging → Run workflow). Critério de saída: `/v1/health` responde
`{"status":"ok"}`. Região do staging: Ohio (us-east-2) até a conta liberar São Paulo.

Custo-alvo do staging: ~US$ 45–60/mês (sem NAT Gateway; 1 tarefa Fargate 0,25 vCPU; banco t4g.micro).
O staging usa só dados fictícios e HTTP sem domínio; HTTPS e domínio entram com a produção.
