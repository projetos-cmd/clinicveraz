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

## Atualização do bootstrap para o servidor único (dez/2026)

O servidor único precisa de um "perfil de máquina" (instance profile). O papel de publicação só
pode criar esse perfil depois que a pilha `clinicveraz-bootstrap` for atualizada com o arquivo
novo (passo acima, "Atualizar a pilha de bootstrap"). Sem isso a publicação falha e a AWS
desfaz a tentativa sozinha, sem afetar o que está no ar.

## Ambientes

| Pilha | Modelo | O que tem |
| --- | --- | --- |
| `clinicveraz-staging-base` | `infra/base.yaml` | Repositório de imagens (ECR, guarda as 5 últimas) |
| `clinicveraz-staging` | `infra/app.yaml` | Rede, CloudFront (https), servidor único; na fase A ainda o balanceador, Fargate e RDS |

Região: Ohio (us-east-2). Endereço: o `SiteUrl` da pilha (CloudFront, https).

### Servidor único (uso interno)

- Uma máquina **t4g.nano** (ARM, 0,5 GB + 1 GB de swap) com Docker: container `clinic-app` (API e
  painel) e `clinic-db` (Postgres 16). O banco fica num **disco separado de 2 GB** (`/data`), que
  sobrevive à troca da máquina e ganha snapshot se o disco sair da pilha.
- Só o CloudFront alcança a máquina (porta 80, lista de endereços do CloudFront). Não há SSH:
  comandos e publicação passam pelo SSM (`scripts/ssm-run.sh`).
- **Publicação**: merge na `main` → CI → `Deploy staging` monta a imagem (Intel + ARM), faz um
  backup do banco e troca o container da API. Se a versão nova não responder, volta a anterior.
- **Backup**: todo dia às 03h (Brasília) e antes de cada publicação, no bucket
  `clinicveraz-staging-backups-<conta>`, guardado 30 dias. Se o banco do servidor estiver vazio
  (máquina nova), a publicação restaura sozinha o backup diário mais recente.
- **Senha do admin**: Actions → "Redefinir senha do administrador" (mesmo cofre de antes).

Restaurar um backup específico à mão (Systems Manager → Run Command → AWS-RunShellScript no servidor):

```sh
aws s3 cp s3://clinicveraz-staging-backups-<conta>/diario/AAAA-MM-DD.dump - | \
  docker exec -i clinic-db pg_restore -U app_admin -d agendamento --clean --if-exists --no-owner --no-privileges
```

### Migração (fase A → fase B)

- **Fase A** (este modelo): o servidor sobe ao lado da estrutura antiga. Na primeira publicação,
  com o banco do servidor vazio, os dados são copiados do RDS (a publicação confere as contagens
  de unidades, equipe, reservas e procedimentos), e só então o CloudFront passa a apontar para o
  servidor (`Origem=servidor`) e o Fargate vai a zero.
- **Fase B** (PR seguinte, depois da conferência): remove balanceador, Fargate e RDS. O RDS deixa
  um snapshot final (`DeletionPolicy: Snapshot`).

Custo estimado depois da fase B: ~US$ 9–11/mês (máquina ~3, IP fixo ~3,6, discos ~0,8,
cofre ~0,8–1,2, backup/logs/imagens centavos; CloudFront dentro da cota gratuita).
