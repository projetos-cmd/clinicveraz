BEGIN;
-- Cancelamento e remarcação só com a equipe, pelo WhatsApp da clínica.
ALTER TABLE clinic
  ADD COLUMN whatsapp_e164 text CHECK (whatsapp_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  ADD COLUMN cancel_policy_text text,
  ADD COLUMN cancel_policy_version integer NOT NULL DEFAULT 1;

UPDATE clinic SET
  whatsapp_e164 = COALESCE(whatsapp_e164, '+5511919626530'),
  cancel_policy_text = COALESCE(cancel_policy_text,
    'O horário fica garantido depois que o pagamento é confirmado. Remarcações e cancelamentos são feitos somente com a nossa equipe, pelo WhatsApp (11) 91962-6530: o site não cancela reservas. Fale com a gente o quanto antes; primeiro tentamos encontrar um novo horário para você. Se o cancelamento for confirmado pela equipe, o valor pago é devolvido integralmente pelo mesmo meio de pagamento.');

-- Prova de que a cliente viu a política em vigor quando reservou.
ALTER TABLE appointment ADD COLUMN cancel_policy_version integer;
COMMIT;
