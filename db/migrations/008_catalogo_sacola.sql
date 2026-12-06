BEGIN;
-- Catálogo por unidade: cada linha de `service` é a oferta de um procedimento numa unidade,
-- com preço por unidade de medida (ml) e quantidade mínima e máxima.
ALTER TABLE service
  ADD COLUMN unit_label    text NOT NULL DEFAULT 'ml' CHECK (unit_label IN ('ml')),
  ADD COLUMN min_qty       integer NOT NULL DEFAULT 1 CHECK (min_qty >= 1),
  ADD COLUMN max_qty       integer NOT NULL DEFAULT 1 CHECK (max_qty BETWEEN 1 AND 20),
  ADD COLUMN short_benefit text CHECK (char_length(short_benefit) <= 90),
  ADD COLUMN objectives    text[] NOT NULL DEFAULT '{}',   -- entrada por objetivo (estrutura pronta, ainda não exibida)
  -- Ficha do procedimento (o que a cliente vê ao tocar no cartão). Texto curto, faixa média, sem promessa.
  ADD COLUMN info_session  text CHECK (char_length(info_session)  <= 60),  -- duração do procedimento: '30 a 45 min'
  ADD COLUMN info_result   text CHECK (char_length(info_result)   <= 60),  -- durabilidade do resultado: '9 a 12 meses, em média'
  ADD COLUMN info_recovery text CHECK (char_length(info_recovery) <= 60),  -- recuperação: 'volta à rotina no mesmo dia'
  ADD COLUMN info_comfort  text CHECK (char_length(info_comfort)  <= 60),  -- anestesia/desconforto: 'anestésico tópico'
  ADD CONSTRAINT service_qty_range CHECK (max_qty >= min_qty);
COMMENT ON COLUMN service.info_session IS 'Ficha: igual em todas as unidades (o painel replica pelo nome do procedimento)';
COMMENT ON COLUMN service.price_cents IS 'Preço por unidade de medida (ex.: por ml) nesta unidade';

UPDATE service SET name = 'Ácido hialurônico', max_qty = 3 WHERE name = 'Ácido hialurônico 1 ml';

-- Visita com vários procedimentos (sacola): a reserva é a visita; os itens, os procedimentos.
CREATE TABLE appointment_item (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id   uuid NOT NULL REFERENCES appointment(id) ON DELETE CASCADE,
  service_id       uuid NOT NULL REFERENCES service(id),
  quantity         integer NOT NULL CHECK (quantity >= 1),
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),  -- preço da época
  total_cents      integer NOT NULL CHECK (total_cents >= 0),
  removed_at       timestamptz,                                      -- retirado pela equipe (PR 3)
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (appointment_id, service_id)
);
CREATE INDEX appointment_item_service_idx ON appointment_item (service_id) WHERE removed_at IS NULL;

-- Reservas existentes viram visitas de um item.
INSERT INTO appointment_item (appointment_id, service_id, quantity, unit_price_cents, total_cents)
SELECT id, service_id, 1, price_cents, price_cents FROM appointment;

-- Presente: quem paga é a cliente da conta; quem vai ser atendida pode ser outra pessoa.
ALTER TABLE appointment
  ADD COLUMN beneficiary_name      text,
  ADD COLUMN beneficiary_phone_e164 text CHECK (beneficiary_phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  ADD CONSTRAINT appointment_beneficiary_pair CHECK ((beneficiary_name IS NULL) = (beneficiary_phone_e164 IS NULL));
COMMIT;
