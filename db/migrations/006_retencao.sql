BEGIN;
-- Retenção: cada pedido de cancelamento/remarcação vira um contato registrado, com motivo e resultado.
CREATE TABLE appointment_contact (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES appointment(id),
  staff_id       uuid NOT NULL REFERENCES staff_user(id),
  reason         text NOT NULL CHECK (reason IN ('imprevisto', 'agenda', 'preco', 'medo', 'saude', 'insatisfacao', 'outro')),
  outcome        text NOT NULL CHECK (outcome IN ('remarcado', 'credito', 'cancelado', 'mantido')),
  note           text,
  from_starts_at timestamptz,
  to_starts_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX appointment_contact_created_idx ON appointment_contact (created_at);
CREATE INDEX appointment_contact_appt_idx ON appointment_contact (appointment_id);

-- Crédito da cliente: o valor pago fica na clínica para uma próxima reserva.
CREATE TABLE customer_credit (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id       uuid NOT NULL REFERENCES organization(id),
  customer_id           uuid NOT NULL REFERENCES customer(id),
  amount_cents          integer NOT NULL CHECK (amount_cents > 0),
  origin_appointment_id uuid NOT NULL UNIQUE REFERENCES appointment(id),
  created_by_staff_id   uuid NOT NULL REFERENCES staff_user(id),
  expires_at            timestamptz,
  used_at               timestamptz,
  used_appointment_id   uuid UNIQUE REFERENCES appointment(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  CHECK ((used_at IS NULL) = (used_appointment_id IS NULL))
);
CREATE INDEX customer_credit_customer_idx ON customer_credit (customer_id) WHERE used_at IS NULL;

ALTER TABLE appointment ADD COLUMN paid_with_credit_id uuid REFERENCES customer_credit(id);
COMMIT;
