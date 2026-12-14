#!/usr/bin/env bash
# Prepara e atualiza o servidor único (Amazon Linux 2023, arm64). Roda como root, via SSM, a cada
# publicação. Idempotente: na primeira vez instala tudo; nas seguintes só troca a imagem da API.
#
# Variáveis (a publicação preenche):
#   IMAGE, AWS_REGION, VOLUME_ID, BUCKET, LOG_GROUP, TOKEN_SECRET_ARN, ADMIN_SECRET_ARN
#   APP_ENV, SEED_DEMO, OTP_DEMO, PAYMENT_PROVIDER, ADMIN_EMAIL, PUBLIC_SITE, FINANCEIRO
#   MP_SECRET_ARN (opcional)
#   IMPORT_RDS_HOST + IMPORT_RDS_SECRET_ARN (opcional): de onde copiar os dados se o banco local estiver vazio
set -euo pipefail
: "${IMAGE:?}" "${AWS_REGION:?}" "${VOLUME_ID:?}" "${BUCKET:?}" "${LOG_GROUP:?}"
: "${TOKEN_SECRET_ARN:?}" "${ADMIN_SECRET_ARN:?}" "${APP_ENV:?}"
export AWS_DEFAULT_REGION="$AWS_REGION"
export HOME="${HOME:-/root}"   # o SSM roda sem HOME; o docker login precisa dele

DIR=/opt/clinic
DATA=/data
PG_IMAGE=public.ecr.aws/docker/library/postgres:16-alpine
log() { echo "== $*"; }
logopts() { echo "--log-driver awslogs --log-opt awslogs-region=$AWS_REGION --log-opt awslogs-group=$LOG_GROUP --log-opt awslogs-stream=servidor-$1"; }
sec() { aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text; }

mkdir -p "$DIR"
chmod 700 "$DIR"

# ---------------------------------------------------------------- 1. Memória: 1 GB de swap
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  log "Criando 1 GB de swap"
  [ -f /swapfile ] || { dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none; chmod 600 /swapfile; mkswap /swapfile >/dev/null; }
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap defaults 0 0' >>/etc/fstab
fi
echo 'vm.swappiness=10' >/etc/sysctl.d/90-clinic.conf
sysctl -q -p /etc/sysctl.d/90-clinic.conf

# ---------------------------------------------------------------- 2. Docker
if ! command -v docker >/dev/null || ! command -v jq >/dev/null; then
  log "Instalando Docker"
  dnf install -y -q docker jq
fi
# O Docker só sobe depois do disco de dados montado: sem isso, o Postgres poderia iniciar um banco vazio.
mkdir -p /etc/systemd/system/docker.service.d
printf '[Unit]\nRequiresMountsFor=%s\n' "$DATA" >/etc/systemd/system/docker.service.d/dados.conf

# ---------------------------------------------------------------- 3. Disco de dados (separado da máquina)
SERIAL=${VOLUME_ID//-/}
DEV=""
for _ in $(seq 1 30); do
  DEV=$(lsblk -dno NAME,SERIAL | awk -v s="$SERIAL" '$2==s {print "/dev/"$1}')
  [ -n "$DEV" ] && break
  sleep 2
done
[ -n "$DEV" ] || { echo "Disco de dados $VOLUME_ID não apareceu na máquina"; exit 1; }
if ! mountpoint -q "$DATA"; then
  if ! blkid "$DEV" >/dev/null 2>&1; then
    log "Formatando o disco de dados (primeiro uso)"
    mkfs.xfs -q "$DEV"
  fi
  mkdir -p "$DATA"
  UUID=$(blkid -s UUID -o value "$DEV")
  grep -q "UUID=$UUID " /etc/fstab || echo "UUID=$UUID $DATA xfs defaults,nofail 0 2" >>/etc/fstab
  mount "$DATA"
fi
systemctl daemon-reload
systemctl enable --now docker >/dev/null

# ---------------------------------------------------------------- 4. Postgres local
# Senha só para a rede interna do Docker (o banco não tem porta aberta para fora da máquina).
if [ ! -s "$DATA/db_password" ]; then
  (umask 077; openssl rand -hex 24 >"$DATA/db_password")
fi
DBPW=$(cat "$DATA/db_password")
mkdir -p "$DATA/pg"
docker network inspect clinic >/dev/null 2>&1 || docker network create clinic >/dev/null

if [ "$(docker inspect -f '{{.State.Running}}' clinic-db 2>/dev/null || true)" != "true" ]; then
  log "Subindo o Postgres"
  docker rm -f clinic-db >/dev/null 2>&1 || true
  # shellcheck disable=SC2046
  docker run -d --name clinic-db --network clinic --restart unless-stopped \
    -e POSTGRES_USER=app_admin -e POSTGRES_PASSWORD="$DBPW" -e POSTGRES_DB=agendamento \
    -v "$DATA/pg:/var/lib/postgresql/data" $(logopts postgres) \
    "$PG_IMAGE" \
    -c shared_buffers=32MB -c effective_cache_size=128MB -c work_mem=2MB \
    -c maintenance_work_mem=16MB -c max_connections=20 -c wal_buffers=1MB >/dev/null
fi
for i in $(seq 1 60); do
  docker exec clinic-db pg_isready -q -U app_admin -d agendamento && break
  [ "$i" = 60 ] && { echo "Postgres não ficou pronto"; docker logs --tail 30 clinic-db; exit 1; }
  sleep 2
done
q() { docker exec -i clinic-db psql -U app_admin -d agendamento -v ON_ERROR_STOP=1 -qtA "$@"; }
contagem() { q -c "select 'unidades='||(select count(*) from clinic)||' equipe='||(select count(*) from staff_user)||' reservas='||(select count(*) from appointment)||' procedimentos='||(select count(*) from service)"; }

# ---------------------------------------------------------------- 5. Banco vazio: copiar os dados
VAZIO=$(q -c "select to_regclass('public.schema_migrations') is null")
if [ "$VAZIO" = "t" ]; then
  if [ -n "${IMPORT_RDS_HOST:-}" ]; then
    log "Copiando os dados do banco antigo (RDS) para o servidor"
    PGPASSWORD=$(sec "$IMPORT_RDS_SECRET_ARN" | jq -r .password)
    export PGPASSWORD
    rds() { docker run --rm -i -e PGPASSWORD -e PGSSLMODE=require "$PG_IMAGE" "$@"; }
    ANTES=$(rds psql -h "$IMPORT_RDS_HOST" -U app_admin -d agendamento -qtA -c "select 'unidades='||(select count(*) from clinic)||' equipe='||(select count(*) from staff_user)||' reservas='||(select count(*) from appointment)||' procedimentos='||(select count(*) from service)")
    (umask 077; rds pg_dump -h "$IMPORT_RDS_HOST" -U app_admin -d agendamento -Fc --no-owner --no-privileges >"$DATA/importacao.dump")
    docker exec -i clinic-db pg_restore -U app_admin -d agendamento --no-owner --no-privileges --exit-on-error <"$DATA/importacao.dump"
    rm -f "$DATA/importacao.dump"
    unset PGPASSWORD
    DEPOIS=$(contagem)
    echo "Banco antigo: $ANTES"
    echo "Servidor:     $DEPOIS"
    if [ "$ANTES" != "$DEPOIS" ]; then
      # Desfaz a cópia para a próxima tentativa recomeçar do zero.
      q -c "drop schema public cascade; create schema public;"
      echo "As contagens não batem; nada foi trocado (rode a publicação de novo)"
      exit 1
    fi
  else
    ULTIMO=$(aws s3api list-objects-v2 --bucket "$BUCKET" --prefix diario/ \
      --query 'sort_by(Contents,&LastModified)[-1].Key' --output text 2>/dev/null || true)
    if [ -n "$ULTIMO" ] && [ "$ULTIMO" != "None" ]; then
      log "Banco vazio: restaurando o último backup ($ULTIMO)"
      aws s3 cp "s3://$BUCKET/$ULTIMO" - | docker exec -i clinic-db pg_restore -U app_admin -d agendamento --no-owner --no-privileges --exit-on-error
      echo "Servidor: $(contagem)"
    else
      log "Banco vazio e sem backup: a API cria a estrutura do zero"
    fi
  fi
else
  # Cópia de segurança antes de trocar a versão da API (fica 30 dias).
  log "Backup antes da atualização"
  docker exec clinic-db pg_dump -U app_admin -d agendamento -Fc |
    aws s3 cp - "s3://$BUCKET/publicacao/$(date -u +%Y-%m-%dT%H%M)-${IMAGE##*:}.dump" --only-show-errors
  echo "Servidor: $(contagem)"
fi

# ---------------------------------------------------------------- 6. Configuração da API (cofre -> arquivo local)
log "Lendo o cofre"
TOKEN=$(sec "$TOKEN_SECRET_ARN")
ADMINPW=$(sec "$ADMIN_SECRET_ARN")
MPTOKEN=""
[ -n "${MP_SECRET_ARN:-}" ] && MPTOKEN=$(sec "$MP_SECRET_ARN")
(
  umask 077
  cat >"$DIR/app.env" <<EOF
PORT=3000
NODE_OPTIONS=--max-old-space-size=160
DB_HOST=clinic-db
DB_PORT=5432
DB_NAME=agendamento
DB_USER=app_admin
DB_SSL=false
DB_POOL_MAX=5
DB_PASSWORD=$DBPW
APP_ENV=$APP_ENV
SEED_DEMO=${SEED_DEMO:-false}
OTP_DEMO=${OTP_DEMO:-false}
PAYMENT_PROVIDER=${PAYMENT_PROVIDER:-fake}
ADMIN_EMAIL=${ADMIN_EMAIL:-}
PUBLIC_SITE=${PUBLIC_SITE:-off}
FINANCEIRO=${FINANCEIRO:-off}
TOKEN_SECRET=$TOKEN
ADMIN_INITIAL_PASSWORD=$ADMINPW
MP_ACCESS_TOKEN=$MPTOKEN
EOF
)
unset TOKEN ADMINPW MPTOKEN

# ---------------------------------------------------------------- 7. Trocar a API
log "Baixando a imagem ${IMAGE##*/}"
aws ecr get-login-password | docker login --username AWS --password-stdin "${IMAGE%%/*}" >/dev/null
docker pull -q "$IMAGE" >/dev/null
ANTERIOR=$(cat "$DIR/imagem-atual" 2>/dev/null || true)

sobe_api() {
  docker rm -f clinic-app >/dev/null 2>&1 || true
  # shellcheck disable=SC2046
  docker run -d --name clinic-app --network clinic --restart unless-stopped -p 80:3000 \
    --env-file "$DIR/app.env" $(logopts api) "$1" >/dev/null
}
saudavel() {
  for _ in $(seq 1 45); do
    [ "$(curl -s --max-time 3 http://localhost/v1/health || true)" = '{"status":"ok"}' ] && return 0
    sleep 2
  done
  return 1
}

log "Subindo a API"
sobe_api "$IMAGE"
if ! saudavel; then
  echo "A API nova não respondeu. Últimas linhas:"
  docker logs --tail 40 clinic-app 2>&1 || true
  if [ -n "$ANTERIOR" ] && [ "$ANTERIOR" != "$IMAGE" ]; then
    log "Voltando para a versão anterior"
    sobe_api "$ANTERIOR"
    saudavel || echo "A versão anterior também não respondeu"
  fi
  exit 1
fi
echo "$IMAGE" >"$DIR/imagem-atual"
echo "API no ar: $(curl -s http://localhost/v1/health)"

# ---------------------------------------------------------------- 8. Backup diário (03h de Brasília)
cat >"$DIR/backup.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
docker exec clinic-db pg_dump -U app_admin -d agendamento -Fc |
  aws s3 cp - "s3://$BUCKET/diario/\$(date -u +%F).dump" --region "$AWS_REGION" --only-show-errors
echo "backup ok"
EOF
chmod 700 "$DIR/backup.sh"
cat >/etc/systemd/system/clinic-backup.service <<EOF
[Unit]
Description=Backup diario do banco para o S3
Requires=docker.service
After=docker.service
[Service]
Type=oneshot
ExecStart=$DIR/backup.sh
EOF
cat >/etc/systemd/system/clinic-backup.timer <<'EOF'
[Unit]
Description=Backup diario do banco (06:00 UTC = 03:00 em Brasilia)
[Timer]
OnCalendar=*-*-* 06:00:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now clinic-backup.timer >/dev/null
# Primeiro backup diário já na instalação (se ainda não houver o de hoje).
if ! aws s3api head-object --bucket "$BUCKET" --key "diario/$(date -u +%F).dump" >/dev/null 2>&1; then
  "$DIR/backup.sh"
fi

# ---------------------------------------------------------------- 9. Limpeza
docker image prune -af >/dev/null 2>&1 || true
log "Pronto. Memória:"
free -m | awk 'NR<=3'
