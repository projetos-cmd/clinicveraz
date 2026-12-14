import { HttpStatus } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AvailabilityRepository, ClinicRow } from '../availability/availability.repository';
import { ProblemException, badRequest, notFound } from '../common/problem';
import { Db } from '../db/db.module';
import { StaffUser, seesClinic } from './staff-auth';

export const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'UUID inválido');
export const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data no formato AAAA-MM-DD');
export const ROLE = z.enum(['admin', 'gerente', 'vendedor', 'recepcao']);
export const PHONE = z.string().regex(/^\+[1-9][0-9]{7,14}$/, 'telefone no formato +5511999990000');

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw badRequest(r.error.issues.map((i) => `${i.path.join('.') || 'corpo'}: ${i.message}`).join('; '));
  return r.data;
}
export const conflict = (detail: string) => new ProblemException(HttpStatus.CONFLICT, 'conflict', detail);

export async function audit(c: PoolClient | Db, staff: StaffUser, action: string, entity: string, id: string, before: unknown, after: unknown) {
  const sql = `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, before, after) VALUES ('user', $1, $2, $3, $4, $5, $6)`;
  const args = [staff.id, action, entity, id, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null];
  if (c instanceof Db) await c.query(sql, args);
  else await c.query(sql, args);
}

/** Clínica da organização da pessoa (a primeira, se não vier na URL). */
export async function clinicFor(db: Db, repo: AvailabilityRepository, staff: StaffUser, clinicId?: string): Promise<ClinicRow> {
  const scoped = staff.clinic_ids?.length ? staff.clinic_ids : null;
  const id =
    clinicId ??
    (
      await db.query<{ id: string }>(
        `SELECT id FROM clinic WHERE organization_id = $1 AND archived_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2)) ORDER BY created_at LIMIT 1`,
        [staff.organization_id, scoped],
      )
    )[0]?.id;
  const ok = id && seesClinic(staff, id) && (await db.query(`SELECT 1 FROM clinic WHERE id = $1 AND organization_id = $2`, [id, staff.organization_id]))[0];
  if (!ok) throw notFound('Clínica não encontrada');
  return (await repo.clinic(id))!;
}


/** Linha de reserva como o painel mostra (agenda, gaveta, respostas das ações). */
export function appointmentRows(db: Db, where: string, args: unknown[]) {
  return db.query(
      `SELECT a.id, a.starts_at, a.ends_at, a.status, a.channel, a.price_cents, a.payment_at_clinic, a.notes, a.hold_expires_at,
              a.professional_id, pr.name AS professional_name, a.checked_in_at, a.service_id,
              COALESCE((SELECT string_agg(s2.name || CASE WHEN i.quantity > 1 OR s2.max_qty > 1 THEN ' · ' || i.quantity || ' ' || s2.unit_label ELSE '' END, ' + ' ORDER BY s2.name)
                          FROM appointment_item i JOIN service s2 ON s2.id = i.service_id WHERE i.appointment_id = a.id AND i.removed_at IS NULL), sv.name) AS service_name,
              (SELECT json_agg(json_build_object('service_id', i.service_id, 'name', s2.name, 'quantity', i.quantity, 'unit_label', s2.unit_label,
                                                 'unit_price_cents', i.unit_price_cents, 'total_cents', i.total_cents, 'id', i.id) ORDER BY s2.name)
                 FROM appointment_item i JOIN service s2 ON s2.id = i.service_id WHERE i.appointment_id = a.id AND i.removed_at IS NULL) AS items,
              a.beneficiary_name, a.beneficiary_phone_e164,
              cu.name AS customer_name, cu.phone_e164 AS customer_phone, cu.email AS customer_email,
              st.name AS booked_by, a.created_at,
              (SELECT p.status FROM payment p WHERE p.appointment_id = a.id ORDER BY p.created_at DESC LIMIT 1) AS payment_status,
              (SELECT p.amount_cents - COALESCE((SELECT sum(r.amount_cents) FROM refund r WHERE r.payment_id = p.id), 0)::int
                 FROM payment p WHERE p.appointment_id = a.id AND p.status IN ('approved', 'partially_refunded') ORDER BY p.created_at DESC LIMIT 1) AS paid_cents,
              a.list_price_cents, a.discount_cents, a.discount_reason, (SELECT name FROM staff_user WHERE id = a.discount_by) AS discount_by,
              (SELECT json_agg(json_build_object('name', s3.name, 'quantity', i.quantity, 'unit_label', s3.unit_label, 'value_cents', i.removed_value_cents,
                                                 'outcome', i.removed_outcome, 'reason', i.removed_reason, 'at', i.removed_at, 'by', su3.name) ORDER BY i.removed_at)
                 FROM appointment_item i JOIN service s3 ON s3.id = i.service_id LEFT JOIN staff_user su3 ON su3.id = i.removed_by
                WHERE i.appointment_id = a.id AND i.removed_at IS NOT NULL) AS removed_items,
              (SELECT cc.amount_cents FROM customer_credit cc WHERE cc.id = a.paid_with_credit_id) AS credit_used_cents,
              (SELECT sum(cc.amount_cents)::int FROM customer_credit cc WHERE cc.origin_appointment_id = a.id) AS credit_issued_cents,
              (SELECT json_build_object('outcome', ac.outcome, 'reason', ac.reason, 'at', ac.created_at, 'by', su.name)
                 FROM appointment_contact ac JOIN staff_user su ON su.id = ac.staff_id
                WHERE ac.appointment_id = a.id ORDER BY ac.created_at DESC LIMIT 1) AS last_contact
         FROM appointment a
         LEFT JOIN professional pr ON pr.id = a.professional_id
         JOIN service sv ON sv.id = a.service_id
         JOIN customer cu ON cu.id = a.customer_id
         LEFT JOIN staff_user st ON st.id = a.booked_by_staff_id
        WHERE ${where} ORDER BY a.starts_at`,
    args,
  );
}
