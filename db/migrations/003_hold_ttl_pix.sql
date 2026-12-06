-- Migration 003: o Pix do Mercado Pago tem expiração mínima de 30 minutos,
-- e a reserva provisória precisa durar o mesmo que a cobrança.
BEGIN;
ALTER TABLE clinic ALTER COLUMN hold_ttl_minutes SET DEFAULT 30;
ALTER TABLE clinic ADD CONSTRAINT clinic_hold_ttl_min_pix CHECK (hold_ttl_minutes >= 30) NOT VALID;
UPDATE clinic SET hold_ttl_minutes = 30 WHERE hold_ttl_minutes < 30;
ALTER TABLE clinic VALIDATE CONSTRAINT clinic_hold_ttl_min_pix;
COMMIT;

-- Imagem do QR Code Pix devolvida pelo gateway (base64), para o site exibir.
ALTER TABLE payment ADD COLUMN IF NOT EXISTS pix_qr_base64 text;
