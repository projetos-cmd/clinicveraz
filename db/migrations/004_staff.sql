BEGIN;
-- Painel da equipe: usuários internos com papel.
CREATE TYPE staff_role AS ENUM ('admin', 'gerente', 'vendedor', 'recepcao');

CREATE TABLE staff_user (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organization(id),
  name             text NOT NULL,
  email            text NOT NULL,
  password_hash    text NOT NULL,             -- scrypt
  role             staff_role NOT NULL,
  active           boolean NOT NULL DEFAULT true,
  failed_logins    smallint NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  last_login_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX staff_user_email_uq ON staff_user (lower(email));

-- Procedimento "removido" vira arquivado: some do site e do painel, mas o histórico de reservas continua íntegro.
ALTER TABLE service ADD COLUMN archived_at timestamptz;

-- Reserva lançada pela equipe, sem pagamento online.
ALTER TABLE appointment
  ADD COLUMN booked_by_staff_id uuid REFERENCES staff_user(id),
  ADD COLUMN payment_at_clinic boolean NOT NULL DEFAULT false,
  ADD COLUMN notes text;
CREATE INDEX appointment_clinic_starts_idx ON appointment (clinic_id, starts_at);
COMMIT;
