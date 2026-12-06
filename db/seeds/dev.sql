-- Seed de desenvolvimento (VERAZ, pagamento integral): 1 clínica, 2 profissionais, ácido hialurônico 1 ml.
-- Preço é PLACEHOLDER (pendência aberta: definir preço real).
BEGIN;

INSERT INTO organization (id, name) VALUES
  ('11111111-1111-1111-1111-111111111111', 'Grupo (dev)');

INSERT INTO clinic (id, organization_id, name, deposit_pct, hold_ttl_minutes, external_system) VALUES
  ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', 'VERAZ Penha', 100, 30, 'clinicorp');

-- Unidade Penha: segunda a sábado, manhã 10h–13h, tarde 13h–18h, noite 18h–20h; blocos de 15 min.
UPDATE clinic SET slug = 'penha' WHERE id = '22222222-2222-2222-2222-222222222222';
INSERT INTO clinic_hours (clinic_id, weekday, period, start_time, end_time)
SELECT '22222222-2222-2222-2222-222222222222', d, p.period, p.s, p.e
  FROM generate_series(1, 6) AS d
 CROSS JOIN (VALUES ('manha', time '10:00', time '13:00'), ('tarde', time '13:00', time '18:00'), ('noite', time '18:00', time '20:00')) AS p(period, s, e);

INSERT INTO professional (id, organization_id, name, council, council_number, council_uf) VALUES
  ('33333333-3333-3333-3333-333333333331', '11111111-1111-1111-1111-111111111111', 'Dra. Ana (dev)', 'CRM', '000000', 'SP'),
  ('33333333-3333-3333-3333-333333333332', '11111111-1111-1111-1111-111111111111', 'Dra. Bia (dev)', 'CRO', '000000', 'SP');

UPDATE clinic SET whatsapp_e164 = '+5511919626530',
  cancel_policy_text = 'O horário fica garantido depois que o pagamento é confirmado. Remarcações e cancelamentos são feitos somente com a nossa equipe, pelo WhatsApp (11) 91962-6530: o site não cancela reservas. Fale com a gente o quanto antes; primeiro tentamos encontrar um novo horário para você. Se o cancelamento for confirmado pela equipe, o valor pago é devolvido integralmente pelo mesmo meio de pagamento.'
  WHERE whatsapp_e164 IS NULL;

INSERT INTO clinic_professional VALUES
  ('22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333331'),
  ('22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333332');

INSERT INTO resource (id, clinic_id, type, name) VALUES
  ('44444444-4444-4444-4444-444444444441', '22222222-2222-2222-2222-222222222222', 'room', 'Sala 1'),
  ('44444444-4444-4444-4444-444444444442', '22222222-2222-2222-2222-222222222222', 'room', 'Sala 2');

INSERT INTO service (id, clinic_id, name, category, duration_min, buffer_after_min, price_cents,
                     requires_anamnesis, return_cycle_days, bookable_online) VALUES
  ('55555555-5555-5555-5555-555555555555', '22222222-2222-2222-2222-222222222222',
   'Ácido hialurônico', 'injetavel', 45, 15, 150000, true, 270, true);
UPDATE service SET max_qty = 3, short_benefit = 'Volume e contorno com aspecto natural',
  info_session = '30 a 45 min', info_result = '9 a 12 meses, em média', info_recovery = 'Volta à rotina no mesmo dia', info_comfort = 'Anestésico tópico' WHERE id = '55555555-5555-5555-5555-555555555555';

INSERT INTO service_resource_requirement VALUES ('55555555-5555-5555-5555-555555555555', 'room', 1);
INSERT INTO service_professional VALUES
  ('55555555-5555-5555-5555-555555555555', '33333333-3333-3333-3333-333333333331'),
  ('55555555-5555-5555-5555-555555555555', '33333333-3333-3333-3333-333333333332');

-- Blocos fixos para o online (plano B Clinicorp): Ana ter/qui 09–12, Bia qua 14–18
INSERT INTO schedule_template (clinic_id, resource_type, resource_id, weekday, start_time, end_time, valid_from) VALUES
  ('22222222-2222-2222-2222-222222222222', 'professional', '33333333-3333-3333-3333-333333333331', 2, '09:00', '12:00', '2026-11-01'),
  ('22222222-2222-2222-2222-222222222222', 'professional', '33333333-3333-3333-3333-333333333331', 4, '09:00', '12:00', '2026-11-01'),
  ('22222222-2222-2222-2222-222222222222', 'professional', '33333333-3333-3333-3333-333333333332', 3, '14:00', '18:00', '2026-11-01');

COMMIT;
