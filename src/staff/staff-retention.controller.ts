import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { AvailabilityService } from '../availability/availability.controller';
import { AvailabilityRepository } from '../availability/availability.repository';
import { blockFor } from '../availability/engine';
import { BookingService } from '../booking/booking.service';
import { ProblemException, badRequest, notFound } from '../common/problem';
import { Db } from '../db/db.module';
import { Requires, Staff, StaffGuard, StaffUser } from './staff-auth';
import { DAY, PHONE, UUID, appointmentRows, audit, clinicFor, conflict, parse } from './staff-common';

export const REASONS = ['imprevisto', 'agenda', 'preco', 'medo', 'saude', 'insatisfacao', 'outro'] as const;

const Retention = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('remarcado'), reason: z.enum(REASONS), note: z.string().trim().max(500).optional(), starts_at: z.string().min(10), professional_id: UUID }),
  z.object({ outcome: z.literal('credito'), reason: z.enum(REASONS), note: z.string().trim().max(500).optional() }),
  z.object({ outcome: z.literal('cancelado'), reason: z.enum(REASONS), note: z.string().trim().max(500).optional() }),
  z.object({ outcome: z.literal('mantido'), reason: z.enum(REASONS), note: z.string().trim().max(500).optional() }),
]);

/**
 * Atendimento de quem pede para cancelar ou remarcar (sempre pelo WhatsApp).
 * Ordem pensada para manter a venda: remarcar → crédito → cancelar com estorno.
 */
@Controller('staff')
@UseGuards(StaffGuard)
export class StaffRetentionController {
  constructor(
    private readonly db: Db,
    private readonly repo: AvailabilityRepository,
    private readonly availability: AvailabilityService,
    private readonly booking: BookingService,
  ) {}

  private async appointment(id: string, staff: StaffUser) {
    const a = (
      await this.db.query<{ id: string; status: string; clinic_id: string; customer_id: string; service_id: string; starts_at: Date; professional_id: string; paid_with_credit_id: string | null }>(
        `SELECT a.id, a.status, a.clinic_id, a.customer_id, a.service_id, a.starts_at, a.professional_id, a.paid_with_credit_id
           FROM appointment a JOIN clinic c ON c.id = a.clinic_id WHERE a.id = $1 AND c.organization_id = $2`,
        [id, staff.organization_id],
      )
    )[0];
    if (!a) throw notFound('Reserva não encontrada');
    return a;
  }

  private async contact(staff: StaffUser, id: string, reason: string, outcome: string, note?: string, from?: Date, to?: Date) {
    await this.db.query(
      `INSERT INTO appointment_contact (appointment_id, staff_id, reason, outcome, note, from_starts_at, to_starts_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, staff.id, reason, outcome, note ?? null, from ?? null, to ?? null],
    );
  }

  /** Horários livres para remarcar, sem contar o horário que a própria reserva ocupa. */
  @Get('appointments/:id/reschedule-options')
  @Requires('operar_agenda')
  async options(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: Record<string, string>) {
    const p = parse(z.object({ day: DAY, professional_id: UUID.optional() }), q);
    const a = await this.appointment(id, u);
    const clinic = await clinicFor(this.db, this.repo, u, a.clinic_id);
    const service = await this.repo.serviceForStaff(clinic.id, a.service_id);
    if (!service) throw notFound('Procedimento não está mais disponível');
    const slots = await this.availability.slots(clinic, service, p.day, p.day, p.professional_id, new Date(), 0, a.id);
    return { slots: slots.map((s) => ({ starts_at: s.startsAt, ends_at: s.endsAt, professional_id: s.professionalId, professional_name: s.professionalName })) };
  }

  @Post('appointments/:id/retention')
  @HttpCode(200)
  @Requires('operar_agenda')
  async handle(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(Retention, body);
    const a = await this.appointment(id, u);
    if (b.outcome !== 'mantido' && a.status !== 'confirmed') {
      throw new ProblemException(HttpStatus.CONFLICT, 'invalid_transition', `Só reservas confirmadas podem ser remarcadas, viradas em crédito ou canceladas aqui (status: ${a.status})`);
    }

    if (b.outcome === 'mantido') {
      await this.contact(u, id, b.reason, 'mantido', b.note);
      await audit(this.db, u, 'retention_kept', 'appointment', id, null, { reason: b.reason });
      return { appointment: await this.one(id) };
    }

    if (b.outcome === 'cancelado') {
      const r = await this.booking.cancel(id, { staff: true }, `${b.reason}${b.note ? ': ' + b.note : ''}`);
      await this.contact(u, id, b.reason, 'cancelado', b.note);
      await audit(this.db, u, 'retention_canceled', 'appointment', id, { status: a.status }, { status: 'canceled', refund: !!r.refund });
      return { appointment: await this.one(id), refund: r.refund ?? null };
    }

    if (b.outcome === 'credito') {
      const paid = (
        await this.db.query<{ cents: number | null }>(
          `SELECT COALESCE(
              (SELECT amount_cents FROM payment WHERE appointment_id = $1 AND status = 'approved' ORDER BY created_at DESC LIMIT 1),
              (SELECT amount_cents FROM customer_credit WHERE id = $2)) AS cents`,
          [id, a.paid_with_credit_id],
        )
      )[0].cents;
      if (!paid) throw new ProblemException(HttpStatus.CONFLICT, 'nothing_paid', 'Esta reserva não tem valor pago para virar crédito. Remarque ou cancele.');
      const credit = await this.db.tx(async (c) => {
        const cur = (await c.query(`SELECT status FROM appointment WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (cur.status !== 'confirmed') throw conflict('A reserva mudou enquanto você atendia. Atualize a agenda.');
        await c.query(`UPDATE appointment SET status = 'canceled', canceled_by = 'clinic', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, `crédito: ${b.reason}`]);
        await c.query(`UPDATE appointment_slot SET active = false WHERE appointment_id = $1`, [id]);
        const cr = (
          await c.query<{ id: string; amount_cents: number }>(
            `INSERT INTO customer_credit (organization_id, customer_id, amount_cents, origin_appointment_id, created_by_staff_id)
             VALUES ($1,$2,$3,$4,$5) RETURNING id, amount_cents`,
            [u.organization_id, a.customer_id, paid, id, u.id],
          )
        ).rows[0];
        await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,'credit.issued','appointment',$2,$3)`, [
          a.clinic_id,
          id,
          JSON.stringify({ amount_cents: paid }),
        ]);
        await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,'slot.released','appointment',$2,'{"reason":"credit"}')`, [a.clinic_id, id]);
        return cr;
      });
      await this.contact(u, id, b.reason, 'credito', b.note);
      await audit(this.db, u, 'retention_credit', 'appointment', id, { status: 'confirmed' }, { credit_id: credit.id, amount_cents: credit.amount_cents });
      return { appointment: await this.one(id), credit };
    }

    // remarcado: mesmo pagamento, novo horário.
    const clinic = await clinicFor(this.db, this.repo, u, a.clinic_id);
    const service = await this.repo.serviceForStaff(clinic.id, a.service_id);
    if (!service) throw notFound('Procedimento não está mais disponível');
    const starts = new Date(b.starts_at);
    if (Number.isNaN(starts.getTime())) throw badRequest('starts_at inválido');
    const day = DateTime.fromJSDate(starts, { zone: clinic.timezone }).toISODate()!;
    const match = (await this.availability.slots(clinic, service, day, day, b.professional_id, new Date(), 0, id)).find((s) => Date.parse(s.startsAt) === starts.getTime());
    if (!match) throw new ProblemException(HttpStatus.CONFLICT, 'slot_taken', 'Horário indisponível para esta profissional');
    const block = blockFor(starts, { durationMin: service.duration_min, bufferBeforeMin: service.buffer_before_min, bufferAfterMin: service.buffer_after_min });
    const range = `[${new Date(block.start).toISOString()},${new Date(block.end).toISOString()})`;
    const ends = new Date(starts.getTime() + service.duration_min * 60_000);
    try {
      await this.db.tx(async (c) => {
        const cur = (await c.query(`SELECT status FROM appointment WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (cur.status !== 'confirmed') throw conflict('A reserva mudou enquanto você atendia. Atualize a agenda.');
        // A ocupação antiga sai (o histórico fica no contato e no evento) e a nova entra, na mesma transação.
        await c.query(`DELETE FROM appointment_slot WHERE appointment_id = $1`, [id]);
        await c.query(`UPDATE appointment SET starts_at = $2, ends_at = $3, professional_id = $4, updated_at = now() WHERE id = $1`, [id, starts, ends, b.professional_id]);
        await c.query(`INSERT INTO appointment_slot (appointment_id, clinic_id, resource_type, resource_id, during) VALUES ($1,$2,'professional',$3,$4)`, [id, clinic.id, b.professional_id, range]);
        for (const rid of match.resourceIds) {
          await c.query(`INSERT INTO appointment_slot (appointment_id, clinic_id, resource_type, resource_id, during) SELECT $1,$2,type,id,$4 FROM resource WHERE id=$3`, [id, clinic.id, rid, range]);
        }
        await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,'appointment.rescheduled','appointment',$2,$3)`, [
          clinic.id,
          id,
          JSON.stringify({ from: a.starts_at, to: starts.toISOString() }),
        ]);
      });
    } catch (e: any) {
      if (e?.code === '23P01') throw new ProblemException(HttpStatus.CONFLICT, 'slot_taken', 'Esse horário acabou de ser ocupado');
      throw e;
    }
    await this.contact(u, id, b.reason, 'remarcado', b.note, a.starts_at, starts);
    await audit(this.db, u, 'retention_rescheduled', 'appointment', id, { starts_at: a.starts_at, professional_id: a.professional_id }, { starts_at: starts.toISOString(), professional_id: b.professional_id });
    return { appointment: await this.one(id) };
  }

  @Get('appointments/:id/contacts')
  @Requires('agenda')
  async contacts(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.appointment(id, u);
    return {
      data: await this.db.query(
        `SELECT ac.reason, ac.outcome, ac.note, ac.from_starts_at, ac.to_starts_at, ac.created_at, su.name AS by
           FROM appointment_contact ac JOIN staff_user su ON su.id = ac.staff_id WHERE ac.appointment_id = $1 ORDER BY ac.created_at DESC`,
        [id],
      ),
    };
  }

  /** Créditos em aberto da cliente, para usar numa nova reserva. */
  @Get('credits')
  @Requires('reservar')
  async credits(@Staff() u: StaffUser, @Query() q: Record<string, string>) {
    const { phone_e164 } = parse(z.object({ phone_e164: PHONE }), q);
    return {
      data: await this.db.query(
        `SELECT cc.id, cc.amount_cents, cc.created_at, sv.name AS origin_service, cu.name AS customer_name
           FROM customer_credit cc JOIN customer cu ON cu.id = cc.customer_id
           JOIN appointment a ON a.id = cc.origin_appointment_id JOIN service sv ON sv.id = a.service_id
          WHERE cu.organization_id = $1 AND cu.phone_e164 = $2 AND cc.used_at IS NULL AND (cc.expires_at IS NULL OR cc.expires_at > now())
          ORDER BY cc.created_at`,
        [u.organization_id, phone_e164],
      ),
    };
  }

  /** Quanto a equipe retém: resultado dos contatos por motivo e por pessoa. */
  @Get('retention')
  @Requires('agenda')
  async report(@Staff() u: StaffUser, @Query() q: Record<string, string>) {
    const p = parse(z.object({ from: DAY, to: DAY }), q);
    const clinic = await clinicFor(this.db, this.repo, u);
    const lo = DateTime.fromISO(p.from, { zone: clinic.timezone }).startOf('day').toJSDate();
    const hi = DateTime.fromISO(p.to, { zone: clinic.timezone }).plus({ days: 1 }).startOf('day').toJSDate();
    const base = `FROM appointment_contact ac JOIN appointment a ON a.id = ac.appointment_id JOIN staff_user su ON su.id = ac.staff_id
                  WHERE a.clinic_id = $1 AND ac.created_at >= $2 AND ac.created_at < $3`;
    const args = [clinic.id, lo, hi];
    const [byOutcome, byReason, byStaff, recent] = await Promise.all([
      this.db.query(`SELECT ac.outcome, count(*)::int AS n, COALESCE(sum(a.price_cents),0)::int AS value_cents ${base} GROUP BY 1`, args),
      this.db.query(`SELECT ac.reason, ac.outcome, count(*)::int AS n ${base} GROUP BY 1, 2`, args),
      this.db.query(`SELECT su.name, ac.outcome, count(*)::int AS n ${base} GROUP BY 1, 2`, args),
      this.db.query(
        `SELECT ac.created_at, ac.reason, ac.outcome, ac.note, su.name AS by, a.id AS appointment_id, a.price_cents,
                (SELECT name FROM customer WHERE id = a.customer_id) AS customer_name ${base} ORDER BY ac.created_at DESC LIMIT 50`,
        args,
      ),
    ]);
    return { from: p.from, to: p.to, by_outcome: byOutcome, by_reason: byReason, by_staff: byStaff, recent };
  }

  private async one(id: string) {
    return (await appointmentRows(this.db, 'a.id = $1', [id]))[0];
  }
}
