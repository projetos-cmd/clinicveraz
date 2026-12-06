BEGIN;
-- Unidades e agenda por blocos de chegada.
-- A cliente escolhe unidade + horário de chegada (bloco de 15 min); não escolhe profissional nem sala.
-- Cada bloco aceita um número limitado de reservas por unidade e por procedimento; atendimento por ordem de chegada.

-- Endereço exibido no site como texto simples (a coluna jsonb original nunca foi usada).
ALTER TABLE clinic ALTER COLUMN address TYPE text USING address #>> '{}';

ALTER TABLE clinic
  ADD COLUMN slug                    text,
  ADD COLUMN block_minutes           integer NOT NULL DEFAULT 15 CHECK (block_minutes IN (10, 15, 20, 30)),
  ADD COLUMN unit_capacity_per_block integer NOT NULL DEFAULT 2 CHECK (unit_capacity_per_block BETWEEN 1 AND 50),
  ADD COLUMN min_lead_minutes        integer NOT NULL DEFAULT 60 CHECK (min_lead_minutes BETWEEN 0 AND 2880),
  ADD COLUMN booking_horizon_days    integer NOT NULL DEFAULT 30 CHECK (booking_horizon_days BETWEEN 1 AND 180),
  ADD COLUMN rt_name                 text,   -- responsável técnico (preenchido depois)
  ADD COLUMN rt_registry             text,   -- ex.: CRBM 00.000
  ADD COLUMN active                  boolean NOT NULL DEFAULT true,
  ADD COLUMN archived_at             timestamptz;
CREATE UNIQUE INDEX clinic_slug_uq ON clinic (organization_id, slug) WHERE slug IS NOT NULL;

-- Horário de funcionamento por dia da semana e período (manhã, tarde, noite).
-- Blocos começam em start_time e o último começa block_minutes antes de end_time.
CREATE TABLE clinic_hours (
  clinic_id  uuid NOT NULL REFERENCES clinic(id) ON DELETE CASCADE,
  weekday    smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),   -- 0 = domingo
  period     text NOT NULL CHECK (period IN ('manha', 'tarde', 'noite')),
  start_time time NOT NULL,
  end_time   time NOT NULL CHECK (end_time > start_time),
  PRIMARY KEY (clinic_id, weekday, period)
);

-- Fechamentos: feriado, reforma, falta de equipe. Dia inteiro ou trecho.
CREATE TABLE clinic_closure (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id  uuid NOT NULL REFERENCES clinic(id) ON DELETE CASCADE,
  during     tstzrange NOT NULL,
  reason     text NOT NULL,
  created_by uuid REFERENCES staff_user(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX clinic_closure_idx ON clinic_closure USING gist (clinic_id, during);

-- Vagas por bloco para cada procedimento.
ALTER TABLE service ADD COLUMN capacity_per_block integer NOT NULL DEFAULT 3 CHECK (capacity_per_block BETWEEN 1 AND 50);

-- Reserva por bloco: profissional deixa de ser obrigatória; ordem de chegada pelo check-in.
ALTER TABLE appointment ALTER COLUMN professional_id DROP NOT NULL;
ALTER TABLE appointment ADD COLUMN checked_in_at timestamptz;
CREATE INDEX appointment_block_idx ON appointment (clinic_id, starts_at) WHERE status IN ('hold', 'confirmed', 'in_service', 'completed', 'no_show');

-- Unidade existente vira Penha, com o funcionamento combinado: segunda a sábado,
-- manhã 10h–13h (último bloco 12h45), tarde 13h–18h (17h45), noite 18h–20h (19h45).
UPDATE clinic SET name = 'VERAZ Penha', slug = 'penha' WHERE slug IS NULL AND name IN ('VERAZ Piloto (dev)', 'VERAZ Piloto');
UPDATE clinic SET slug = 'unidade-' || left(id::text, 8) WHERE slug IS NULL;
INSERT INTO clinic_hours (clinic_id, weekday, period, start_time, end_time)
SELECT c.id, d, p.period, p.s, p.e
  FROM clinic c
 CROSS JOIN generate_series(1, 6) AS d
 CROSS JOIN (VALUES ('manha', time '10:00', time '13:00'), ('tarde', time '13:00', time '18:00'), ('noite', time '18:00', time '20:00')) AS p(period, s, e)
 WHERE NOT EXISTS (SELECT 1 FROM clinic_hours h WHERE h.clinic_id = c.id);
COMMIT;
