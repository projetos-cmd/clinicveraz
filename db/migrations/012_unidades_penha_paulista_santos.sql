BEGIN;
-- Uso interno: as três unidades já cadastradas, com nome simples. Só age onde a Penha já existe
-- (ambiente real); num banco vazio não faz nada.

-- 1) Nome simples, sem marca: "Radiance Penha" → "Penha"
UPDATE clinic SET name = regexp_replace(name, '^(Radiance|VERAZ)\s+', ''), updated_at = now()
 WHERE name ~ '^(Radiance|VERAZ)\s+';

-- 2) Paulista e Santos, se ainda não existem, copiando as regras da Penha
INSERT INTO clinic (organization_id, name, slug, timezone, deposit_pct, hold_ttl_minutes, refund_on_cancel, cancel_policy_text,
                    cancel_policy_version, unit_capacity_per_block, min_lead_minutes, booking_horizon_days, block_minutes, active)
SELECT p.organization_id, u.name, u.slug, p.timezone, p.deposit_pct, p.hold_ttl_minutes, p.refund_on_cancel, p.cancel_policy_text,
       p.cancel_policy_version, p.unit_capacity_per_block, p.min_lead_minutes, p.booking_horizon_days, p.block_minutes, true
  FROM clinic p
 CROSS JOIN (VALUES ('Paulista', 'paulista'), ('Santos', 'santos')) AS u(name, slug)
 WHERE p.slug = 'penha'
   AND NOT EXISTS (SELECT 1 FROM clinic x WHERE x.organization_id = p.organization_id AND (x.slug LIKE u.slug || '%' OR lower(x.name) LIKE '%' || lower(u.name) || '%') AND x.archived_at IS NULL);

-- 3) Horário: seg a sáb, 10h às 20h (último horário de chegada 19h45), nas unidades novas
INSERT INTO clinic_hours (clinic_id, weekday, period, start_time, end_time)
SELECT c.id, d, h.period, h.s, h.e
  FROM clinic c
 CROSS JOIN generate_series(1, 6) AS d
 CROSS JOIN (VALUES ('manha', time '10:00', time '13:00'), ('tarde', time '13:00', time '18:00'), ('noite', time '18:00', time '20:00')) AS h(period, s, e)
 WHERE c.slug IN ('paulista', 'santos') AND NOT EXISTS (SELECT 1 FROM clinic_hours x WHERE x.clinic_id = c.id);

-- 4) Os procedimentos da Penha também nas novas (a quantidade e as vagas ajustam-se no painel)
INSERT INTO service (clinic_id, name, category, duration_min, buffer_before_min, buffer_after_min, price_cents, bookable_online,
                     requires_anamnesis, capacity_per_block, unit_label, min_qty, max_qty, short_benefit, objectives)
SELECT n.id, s.name, s.category, s.duration_min, s.buffer_before_min, s.buffer_after_min, s.price_cents, s.bookable_online,
       s.requires_anamnesis, s.capacity_per_block, s.unit_label, s.min_qty, s.max_qty, s.short_benefit, s.objectives
  FROM clinic n
  JOIN clinic p ON p.slug = 'penha' AND p.organization_id = n.organization_id
  JOIN service s ON s.clinic_id = p.id AND s.archived_at IS NULL
 WHERE n.slug IN ('paulista', 'santos') AND NOT EXISTS (SELECT 1 FROM service x WHERE x.clinic_id = n.id);
COMMIT;
