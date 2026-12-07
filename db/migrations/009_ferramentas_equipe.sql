BEGIN;
-- Desconto manual da equipe: preço de tabela, desconto, motivo e quem deu.
-- price_cents continua sendo o valor final da visita.
ALTER TABLE appointment
  ADD COLUMN list_price_cents integer CHECK (list_price_cents >= 0),
  ADD COLUMN discount_cents   integer NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  ADD COLUMN discount_reason  text CHECK (char_length(discount_reason) <= 300),
  ADD COLUMN discount_by      uuid REFERENCES staff_user(id),
  ADD CONSTRAINT appointment_discount_reason CHECK (discount_cents = 0 OR discount_reason IS NOT NULL);
COMMENT ON COLUMN appointment.professional_id IS 'Quem aplicou (informado ao concluir; opcional)';

UPDATE appointment a SET list_price_cents = COALESCE((SELECT sum(i.total_cents) FROM appointment_item i WHERE i.appointment_id = a.id), a.price_cents);

-- Retirar um procedimento de uma visita já fechada (atendimento humano, gerente ou administrador).
ALTER TABLE appointment_item
  ADD COLUMN removed_by      uuid REFERENCES staff_user(id),
  ADD COLUMN removed_reason  text CHECK (char_length(removed_reason) <= 300),
  ADD COLUMN removed_outcome text CHECK (removed_outcome IN ('estorno', 'credito', 'sem_valor')),
  ADD COLUMN removed_value_cents integer CHECK (removed_value_cents >= 0);

-- Uma visita pode gerar mais de um crédito (item retirado e, depois, o restante).
ALTER TABLE customer_credit DROP CONSTRAINT customer_credit_origin_appointment_id_key;
CREATE INDEX customer_credit_origin_idx ON customer_credit (origin_appointment_id);
COMMIT;
