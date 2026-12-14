BEGIN;
-- Cada pessoa da equipe enxerga só as unidades dela (vazio = todas, para administrador e gerência geral).
ALTER TABLE staff_user ADD COLUMN clinic_ids uuid[] NOT NULL DEFAULT '{}';
COMMIT;
