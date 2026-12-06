-- Migration 002: códigos de verificação de telefone (OTP)
BEGIN;

CREATE TABLE otp_code (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164   text NOT NULL,
  code_hash    text NOT NULL,          -- HMAC do código; o código em si nunca é gravado
  channel      text NOT NULL,          -- 'whatsapp' | 'sms'
  expires_at   timestamptz NOT NULL,
  attempts     smallint NOT NULL DEFAULT 0,
  consumed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_code_by_phone ON otp_code (phone_e164, created_at DESC);

COMMIT;
