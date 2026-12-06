-- =====================================================================
-- Plataforma de Agendamento das Clínicas — Migration 001 (schema do MVP)
-- PostgreSQL 16 · 20/11/2026
--
-- Convenções
--   * Toda tabela de negócio tem clinic_id (tenant) ou organization_id.
--   * Dinheiro em centavos (integer). Datas em timestamptz (UTC).
--   * Dados sensíveis (CPF, anamnese) ficam cifrados pela aplicação
--     (bytea) + hash para busca. O banco nunca vê o texto puro.
--   * Double booking é barrado no banco (EXCLUDE em appointment_slot).
-- =====================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------------
-- Tipos
-- ---------------------------------------------------------------------
CREATE TYPE appointment_status AS ENUM (
  'hold',          -- horário segurado aguardando sinal
  'confirmed',     -- sinal pago (ou isenção registrada pela recepção)
  'in_service',    -- check-in feito
  'completed',
  'expired',       -- TTL do hold venceu sem pagamento
  'canceled',
  'no_show'
);

CREATE TYPE appointment_channel AS ENUM ('site', 'whatsapp_agent', 'reception', 'professional');

CREATE TYPE resource_type AS ENUM ('professional', 'room', 'equipment');

CREATE TYPE payment_kind   AS ENUM ('deposit', 'balance', 'full', 'package', 'subscription');
CREATE TYPE payment_method AS ENUM ('pix', 'credit_card', 'debit_card', 'cash', 'other');
CREATE TYPE payment_status AS ENUM ('pending', 'approved', 'rejected', 'expired', 'refunded', 'partially_refunded', 'charged_back');

CREATE TYPE consent_purpose AS ENUM ('service', 'marketing_whatsapp', 'marketing_email', 'marketing_sms', 'group_sharing');

CREATE TYPE lead_stage AS ENUM ('captured', 'hold_created', 'converted', 'abandoned');

-- ---------------------------------------------------------------------
-- Estrutura da clínica
-- ---------------------------------------------------------------------
CREATE TABLE organization (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  cnpj        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE clinic (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id         uuid NOT NULL REFERENCES organization(id),
  name                    text NOT NULL,
  timezone                text NOT NULL DEFAULT 'America/Sao_Paulo',
  address                 jsonb,
  -- Política (decisão 20/11: sinal de 20%, devolvido no cancelamento)
  deposit_pct             smallint NOT NULL DEFAULT 20 CHECK (deposit_pct BETWEEN 0 AND 100),
  hold_ttl_minutes        smallint NOT NULL DEFAULT 15 CHECK (hold_ttl_minutes > 0),
  refund_on_cancel        boolean  NOT NULL DEFAULT true,
  cancel_window_hours     smallint,            -- NULL = sem janela (pendência aberta)
  no_show_tolerance_min   smallint NOT NULL DEFAULT 15,
  external_system         text,                -- 'clinicorp'
  external_ref            text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE professional (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid NOT NULL REFERENCES organization(id),
  name               text NOT NULL,
  council            text,                     -- CRM, CRO, CRBM...
  council_number     text,
  council_uf         char(2),
  commission_pct     numeric(5,2),
  active             boolean NOT NULL DEFAULT true,
  external_ref       text,                     -- id no Clinicorp
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Em quais clínicas o profissional atende
CREATE TABLE clinic_professional (
  clinic_id        uuid NOT NULL REFERENCES clinic(id),
  professional_id  uuid NOT NULL REFERENCES professional(id),
  PRIMARY KEY (clinic_id, professional_id)
);

CREATE TABLE resource (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id   uuid NOT NULL REFERENCES clinic(id),
  type        resource_type NOT NULL CHECK (type <> 'professional'),
  name        text NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE service (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id            uuid NOT NULL REFERENCES clinic(id),
  name                 text NOT NULL,          -- MVP: 'Ácido hialurônico 1 ml'
  category             text NOT NULL,          -- genérica, vai para eventos externos ('injetavel')
  duration_min         smallint NOT NULL CHECK (duration_min > 0),
  buffer_before_min    smallint NOT NULL DEFAULT 0,
  buffer_after_min     smallint NOT NULL DEFAULT 0,
  price_cents          integer NOT NULL CHECK (price_cents >= 0),
  requires_evaluation  boolean NOT NULL DEFAULT false,
  requires_anamnesis   boolean NOT NULL DEFAULT true,
  return_cycle_days    smallint,               -- alimenta customer_cycle
  bookable_online      boolean NOT NULL DEFAULT false,
  external_ref         text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- Recurso composto: o que o serviço consome além do profissional
CREATE TABLE service_resource_requirement (
  service_id     uuid NOT NULL REFERENCES service(id) ON DELETE CASCADE,
  resource_type  resource_type NOT NULL CHECK (resource_type <> 'professional'),
  quantity       smallint NOT NULL DEFAULT 1,
  PRIMARY KEY (service_id, resource_type)
);

CREATE TABLE service_professional (
  service_id       uuid NOT NULL REFERENCES service(id) ON DELETE CASCADE,
  professional_id  uuid NOT NULL REFERENCES professional(id),
  PRIMARY KEY (service_id, professional_id)
);

-- Grade base (ex.: blocos fixos reservados no Clinicorp para o MVP)
CREATE TABLE schedule_template (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id      uuid NOT NULL REFERENCES clinic(id),
  resource_type  resource_type NOT NULL,
  resource_id    uuid NOT NULL,                -- professional.id ou resource.id
  weekday        smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),   -- 0 = domingo
  start_time     time NOT NULL,
  end_time       time NOT NULL CHECK (end_time > start_time),
  valid_from     date NOT NULL DEFAULT current_date,
  valid_until    date
);

CREATE TABLE schedule_exception (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id      uuid NOT NULL REFERENCES clinic(id),
  resource_type  resource_type NOT NULL,
  resource_id    uuid NOT NULL,
  during         tstzrange NOT NULL,
  reason         text,
  source         text NOT NULL DEFAULT 'manual'  -- 'manual' | 'clinicorp_sync'
);
CREATE INDEX schedule_exception_lookup ON schedule_exception USING gist (resource_id, during);

-- ---------------------------------------------------------------------
-- Cliente, consentimento, lead, anamnese
-- ---------------------------------------------------------------------
CREATE TABLE customer (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid NOT NULL REFERENCES organization(id),
  name               text NOT NULL,
  phone_e164         text NOT NULL,            -- chave de dedupe
  phone_verified_at  timestamptz,
  email              text,
  cpf_hash           bytea,                    -- HMAC para busca
  cpf_enc            bytea,                    -- cifrado pela aplicação
  birth_date         date,
  utm                jsonb,
  custom_attributes  jsonb NOT NULL DEFAULT '{}'::jsonb,
  anonymized_at      timestamptz,
  external_ref       text,                     -- paciente no Clinicorp
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, phone_e164)
);

CREATE TABLE consent (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    uuid NOT NULL REFERENCES customer(id),
  purpose        consent_purpose NOT NULL,
  terms_version  text NOT NULL,
  granted_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at     timestamptz,
  evidence       jsonb                         -- ip, user agent, canal
);
CREATE UNIQUE INDEX consent_one_active ON consent (customer_id, purpose) WHERE revoked_at IS NULL;

CREATE TABLE lead (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id     uuid NOT NULL REFERENCES clinic(id),
  customer_id   uuid REFERENCES customer(id),
  phone_e164    text NOT NULL,
  name          text,
  service_id    uuid REFERENCES service(id),
  stage         lead_stage NOT NULL DEFAULT 'captured',
  utm           jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE anamnesis_form (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id  uuid NOT NULL REFERENCES service(id),
  version     integer NOT NULL,
  schema      jsonb NOT NULL,                  -- perguntas versionadas
  approved_by uuid REFERENCES professional(id),-- responsável técnico
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (service_id, version)
);

-- ---------------------------------------------------------------------
-- Agenda
-- ---------------------------------------------------------------------
CREATE TABLE appointment (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id         uuid NOT NULL REFERENCES clinic(id),
  customer_id       uuid NOT NULL REFERENCES customer(id),
  service_id        uuid NOT NULL REFERENCES service(id),
  professional_id   uuid NOT NULL REFERENCES professional(id),
  starts_at         timestamptz NOT NULL,
  ends_at           timestamptz NOT NULL CHECK (ends_at > starts_at),
  status            appointment_status NOT NULL DEFAULT 'hold',
  channel           appointment_channel NOT NULL,
  hold_expires_at   timestamptz,
  price_cents       integer NOT NULL,          -- preço no momento da reserva
  deposit_cents     integer NOT NULL,
  deposit_waived_by uuid,                      -- usuário da recepção que isentou
  deposit_waiver_reason text,
  canceled_by       text,                      -- 'customer' | 'clinic'
  cancel_reason     text,
  refused_clinical  boolean NOT NULL DEFAULT false,  -- recusa no dia por contraindicação
  external_ref      text,                      -- agendamento no Clinicorp
  external_sync     text NOT NULL DEFAULT 'pending', -- 'pending' | 'synced' | 'manual_task' | 'failed'
  idempotency_key   text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'hold' OR hold_expires_at IS NOT NULL),
  UNIQUE (clinic_id, idempotency_key)
);
CREATE INDEX appointment_by_customer ON appointment (customer_id, starts_at DESC);
CREATE INDEX appointment_holds_due   ON appointment (hold_expires_at) WHERE status = 'hold';

-- Cada recurso consumido (profissional, sala, equipamento) vira uma linha.
-- O EXCLUDE impede sobreposição no mesmo recurso enquanto a reserva estiver ativa.
CREATE TABLE appointment_slot (
  appointment_id  uuid NOT NULL REFERENCES appointment(id) ON DELETE CASCADE,
  clinic_id       uuid NOT NULL REFERENCES clinic(id),
  resource_type   resource_type NOT NULL,
  resource_id     uuid NOT NULL,
  during          tstzrange NOT NULL,          -- inclui buffers
  active          boolean NOT NULL DEFAULT true,
  PRIMARY KEY (appointment_id, resource_type, resource_id),
  EXCLUDE USING gist (
    resource_type WITH =,
    resource_id   WITH =,
    during        WITH &&
  ) WHERE (active)
);

CREATE TABLE anamnesis_response (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id   uuid NOT NULL REFERENCES appointment(id),
  form_id          uuid NOT NULL REFERENCES anamnesis_form(id),
  answers_enc      bytea NOT NULL,             -- cifrado; só papel 'clinical' decifra
  signed_at        timestamptz NOT NULL,
  exported_pdf_at  timestamptz,                -- anexado no Clinicorp
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE waitlist_entry (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id     uuid NOT NULL REFERENCES clinic(id),
  customer_id   uuid NOT NULL REFERENCES customer(id),
  service_id    uuid NOT NULL REFERENCES service(id),
  window_start  timestamptz NOT NULL,
  window_end    timestamptz NOT NULL,
  notified_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- Pagamentos (Mercado Pago no MVP)
-- ---------------------------------------------------------------------
CREATE TABLE payment (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id          uuid NOT NULL REFERENCES clinic(id),
  appointment_id     uuid REFERENCES appointment(id),
  kind               payment_kind NOT NULL,
  method             payment_method,
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),
  installments       smallint NOT NULL DEFAULT 1,
  status             payment_status NOT NULL DEFAULT 'pending',
  provider           text NOT NULL DEFAULT 'mercadopago',
  provider_ref       text,                     -- id do pagamento no MP
  expires_at         timestamptz,              -- = hold_expires_at (date_of_expiration)
  pix_qr_code        text,
  checkout_url       text,
  approved_at        timestamptz,
  idempotency_key    text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_ref),
  UNIQUE (clinic_id, idempotency_key)
);

CREATE TABLE refund (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id    uuid NOT NULL REFERENCES payment(id),
  amount_cents  integer NOT NULL CHECK (amount_cents > 0),
  reason        text NOT NULL,                 -- 'customer_cancel' | 'clinical_refusal' | 'late_payment' ...
  status        text NOT NULL DEFAULT 'pending',
  provider_ref  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- Eventos, webhooks e mensagens
-- ---------------------------------------------------------------------
-- Outbox transacional: gravado na mesma transação da mudança
CREATE TABLE domain_event (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id       uuid,
  type            text NOT NULL,               -- 'appointment.confirmed' ...
  version         smallint NOT NULL DEFAULT 1,
  aggregate_type  text NOT NULL,
  aggregate_id    uuid NOT NULL,
  data            jsonb NOT NULL,              -- nunca nome de procedimento/dado de saúde
  experiments     jsonb,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz
);
CREATE INDEX domain_event_unpublished ON domain_event (occurred_at) WHERE published_at IS NULL;

-- Webhooks de entrada (Mercado Pago, WhatsApp): dedupe pelo id do provedor
CREATE TABLE inbound_webhook (
  provider           text NOT NULL,
  provider_event_id  text NOT NULL,
  payload            jsonb NOT NULL,
  received_at        timestamptz NOT NULL DEFAULT now(),
  processed_at       timestamptz,
  error              text,
  PRIMARY KEY (provider, provider_event_id)
);

CREATE TABLE webhook_subscription (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id   uuid REFERENCES clinic(id),
  url         text NOT NULL,
  events      text[] NOT NULL,
  secret_enc  bytea NOT NULL,
  active      boolean NOT NULL DEFAULT true
);

CREATE TABLE message (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id     uuid NOT NULL REFERENCES clinic(id),
  customer_id   uuid NOT NULL REFERENCES customer(id),
  channel       text NOT NULL,                 -- 'whatsapp' | 'email' | 'sms'
  template      text NOT NULL,
  trigger_event uuid REFERENCES domain_event(id),
  status        text NOT NULL DEFAULT 'queued',
  provider_ref  text,
  sent_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Tarefa para a recepção quando a sincronização com o Clinicorp é manual (plano B)
CREATE TABLE ops_task (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id       uuid NOT NULL REFERENCES clinic(id),
  kind            text NOT NULL,               -- 'clinicorp_create_booking' | 'clinicorp_cancel_booking' | 'attach_anamnesis'
  appointment_id  uuid REFERENCES appointment(id),
  due_at          timestamptz NOT NULL DEFAULT now(),
  done_at         timestamptz,
  done_by         uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_task_open ON ops_task (clinic_id, due_at) WHERE done_at IS NULL;

-- ---------------------------------------------------------------------
-- Experimentos
-- ---------------------------------------------------------------------
CREATE TABLE experiment (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key              text NOT NULL UNIQUE,       -- 'sinal_20_vs_30'
  hypothesis       text NOT NULL,
  primary_metric   text NOT NULL,
  guardrail        jsonb,                      -- {"metric":"no_show_rate","max":0.25}
  scope_clinic_ids uuid[],                     -- NULL = global
  status           text NOT NULL DEFAULT 'draft', -- draft | running | paused | done
  started_at       timestamptz,
  ended_at         timestamptz
);

CREATE TABLE experiment_variant (
  experiment_id  uuid NOT NULL REFERENCES experiment(id) ON DELETE CASCADE,
  key            text NOT NULL,                -- 'A' | 'B'
  weight         smallint NOT NULL CHECK (weight > 0),
  params         jsonb NOT NULL,               -- {"deposit_pct":30}
  PRIMARY KEY (experiment_id, key)
);

CREATE TABLE experiment_assignment (
  experiment_id  uuid NOT NULL REFERENCES experiment(id),
  unit_id        text NOT NULL,                -- telefone verificado (hash) ou sessão anônima
  variant_key    text NOT NULL,
  assigned_at    timestamptz NOT NULL DEFAULT now(),
  exposed_at     timestamptz,
  PRIMARY KEY (experiment_id, unit_id)
);

-- ---------------------------------------------------------------------
-- Auditoria (LGPD)
-- ---------------------------------------------------------------------
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  actor_type   text NOT NULL,                  -- 'user' | 'system' | 'customer' | 'agent'
  actor_id     text,
  action       text NOT NULL,                  -- 'read_anamnesis', 'refund', 'export_customer'...
  entity_type  text NOT NULL,
  entity_id    text NOT NULL,
  before       jsonb,
  after        jsonb,
  at           timestamptz NOT NULL DEFAULT now()
);

COMMIT;
