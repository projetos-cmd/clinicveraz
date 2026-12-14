#!/usr/bin/env bash
# Teste de fumaça da F1 contra um ambiente publicado (staging).
# Uso: API_URL=http://... scripts/smoke-staging.sh
set -euo pipefail
API="${API_URL:?defina API_URL}/v1"
CLINIC=22222222-2222-2222-2222-222222222222
SERVICE=55555555-5555-5555-5555-555555555555
PHONE="+55119$(shuf -i 10000000-99999999 -n 1)"
EMAIL="smoke.$(date +%s)@example.com"
J='content-type: application/json'
step() { echo "== $*"; }
fail() { echo "::error::$*"; exit 1; }

step "Painel da equipe no ar"
curl -sf -o /dev/null "${API_URL}/brand/marca-icone.svg" || fail "ícone da marca não respondeu"
curl -sf "${API_URL}/equipe/" | grep -q "Painel da equipe" || fail "painel da equipe não respondeu"
[ "$(curl -s -o /dev/null -w "%{http_code}" "$API/staff/me")" = "401" ] || fail "painel aberto sem login"

# Uso só interno (PUBLIC_SITE=off): o site da cliente leva ao painel e o teste não cria reservas
# de mentira na agenda real da equipe.
if [ "$(curl -s -o /dev/null -w "%{http_code}" "${API_URL}/penha")" = "302" ]; then
  step "Modo interno: site da cliente fechado"
  [ "$(curl -s -o /dev/null -w "%{redirect_url}" "${API_URL}/")" = "${API_URL}/equipe/" ] || fail "endereço raiz não leva ao painel"
  echo "Modo interno ok: painel no ar, site da cliente fechado, nenhuma reserva de teste criada"
  exit 0
fi

step "Site da cliente no ar"
curl -sf "${API_URL}/" | grep -q "Radiance" || fail "site não respondeu"

step "Unidade Penha e horários livres (blocos de chegada)"
curl -sf "$API/units/penha" | jq -e '.slug == "penha"' >/dev/null || fail "unidade penha não encontrada"
curl -sf "${API_URL}/penha" | grep -q "/app.js" || fail "endereço /penha não abre o site"
FROM=$(date -u +%F); TO=$(date -u -d '+20 days' +%F)
SLOT=$(curl -sf "$API/clinics/$CLINIC/availability?service_id=$SERVICE&from=$FROM&to=$TO" | jq -c '.slots[0] // empty')
[ -n "$SLOT" ] || fail "nenhum horário livre"
echo "$SLOT" | jq -e '.period and .period_label' >/dev/null || fail "bloco sem período"
echo "$SLOT"

step "Cadastro com consentimento"
LEAD=$(curl -sf -H "$J" -d "{\"name\":\"Teste Fumaça\",\"phone_e164\":\"$PHONE\",\"email\":\"$EMAIL\",\"consents\":[\"service\"],\"terms_version\":\"smoke\"}" \
  "$API/clinics/$CLINIC/leads" | jq -r .id)

step "Código de verificação (modo demonstração)"
CODE=$(curl -sf -H "$J" -d "{\"phone_e164\":\"$PHONE\"}" "$API/otp" | jq -r .demo_code)
[ "$CODE" != "null" ] || fail "staging sem demo_code"
TOKEN=$(curl -sf -H "$J" -d "{\"phone_e164\":\"$PHONE\",\"code\":\"$CODE\"}" "$API/otp/verify" | jq -r .access_token)
AUTH="authorization: Bearer $TOKEN"

step "Reserva provisória (com a política de cancelamento aceita)"
POLICY=$(curl -sf "$API/clinics/$CLINIC" | jq -r .cancel_policy.version)
[ "$POLICY" != "null" ] || fail "clínica sem política de cancelamento"
BODY=$(jq -nc --argjson s "$SLOT" --arg c "$CLINIC" --arg sv "$SERVICE" --arg l "$LEAD" --argjson v "$POLICY" \
  '{clinic_id:$c, service_id:$sv, starts_at:$s.starts_at, lead_id:$l, payment_method:"pix", cancel_policy_version:$v}')
APPT=$(curl -sf -H "$J" -H "$AUTH" -H "idempotency-key: smoke-$(date +%s%N)" -d "$BODY" "$API/appointments")
echo "$APPT" | jq -c '{status, payment: .payment.status, amount: .payment.amount_cents}'
[ "$(echo "$APPT" | jq -r .status)" = "hold" ] || fail "reserva não ficou em hold"
ID=$(echo "$APPT" | jq -r .id); PAY=$(echo "$APPT" | jq -r .payment.id)

QR=$(echo "$APPT" | jq -r .payment.pix.qr_code)
if [[ "$QR" == PIX-SIMULADO* ]]; then
  step "Gateway simulado: pagamento aprovado"
  ST=$(curl -sf -H "$J" -d '{"status":"approved"}' "$API/dev/payments/$PAY/simulate" | jq -r .status)
  [ "$ST" = "confirmed" ] || fail "reserva não confirmou ($ST)"

  step "Reserva paga não se cancela pelo site (vai para o WhatsApp)"
  CODE=$(curl -s -H "$J" -H "$AUTH" -H "idempotency-key: smoke-cancel-$(date +%s%N)" -d '{"reason":"teste de fumaça"}' "$API/appointments/$ID/cancel" | jq -r .code)
  [ "$CODE" = "cancel_via_whatsapp" ] || fail "cancelamento pelo site deveria ser recusado ($CODE)"
  echo "F1 ok (gateway simulado): reservar, pagar, confirmar; cancelamento encaminhado ao WhatsApp"
else
  step "Mercado Pago (teste): Pix real gerado"
  [[ "$QR" == 000201* ]] || fail "QR Code Pix fora do padrão EMV: ${QR:0:20}"
  [ -n "$(echo "$APPT" | jq -r '.payment.pix.qr_code_base64 // empty')" ] || fail "sem imagem do QR"
  echo "QR Pix: ${QR:0:30}..."

  step "Cancelamento antes de pagar (order cancelada no Mercado Pago)"
  R=$(curl -sf -H "$J" -H "$AUTH" -H "idempotency-key: smoke-cancel-$(date +%s%N)" -d '{"reason":"teste de fumaça"}' "$API/appointments/$ID/cancel")
  echo "$R" | jq -c '{status: .appointment.status, payment: .appointment.payment.status}'
  [ "$(echo "$R" | jq -r .appointment.status)" = "canceled" ] || fail "não cancelou"
  echo "F1 ok (Mercado Pago teste): reservar, gerar Pix real, cancelar"
fi
