import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { AvailabilityService, blockView } from '../availability/availability.controller';
import { AvailabilityRepository } from '../availability/availability.repository';
import { BookingService } from '../booking/booking.service';
import { ProblemException, badRequest, notFound } from '../common/problem';
import { Db } from '../db/db.module';
import { Requires, Staff, StaffGuard, StaffUser, seesClinic, onlyOwnBookings } from './staff-auth';
import { DAY, PHONE, UUID, appointmentRows, audit, clinicFor, conflict, parse } from './staff-common';

export const REASONS = ['imprevisto', 'agenda', 'preco', 'medo', 'saude', 'insatisfacao', 'outro'] as const;

const Retention = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('remarcado'), reason: z.enum(REASONS), note: z.string().trim().max(500).optional(), starts_at: z.string().min(10) }),
  z.object({ outcome: z.literal('credito'), reason: z.enum(REASONS), note: z.string().trim().max(500).optional() }),
  z.object({ outcome: z.literal('cancelado'), reason: z.enum(REASONS), note: z.string().trim().max(500).optional() }),
  z.object({ outcome: z.literal('mantido'), reason: z.enum(REASONS), note: z.string().trim().max(500).optional() }),
]);

const RemoveItem = z.object({ outcome: z.enum(['estorno', 'credito', 'sem_valor']).optional(), reason: z.string().trim().min(3).max(300) });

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
    if (!a || !seesClinic(staff, a.clinic_id)) throw notFound('Reserva não encontrada');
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
    const p = parse(z.object({ day: DAY }), q);
    const a = await this.appointment(id, u);
    const clinic = await clinicFor(this.db, this.repo, u, a.clinic_id);
    const services = await this.booking.servicesOf(null, clinic.id, a.id);
    if (!services.length) throw notFound('Procedimento não está mais disponível');
    const blocks = await this.availability.blocks(clinic, services, p.day, p.day, { staff: true, ignoreAppointmentId: a.id });
    return { slots: blocks.map(blockView) };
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
              (SELECT p.amount_cents - COALESCE((SELECT sum(r.amount_cents) FROM refund r WHERE r.payment_id = p.id), 0)::int
                 FROM payment p WHERE p.appointment_id = $1 AND p.status IN ('approved', 'partially_refunded') ORDER BY p.created_at DESC LIMIT 1),
              (SELECT amount_cents FROM customer_credit WHERE id = $2))
            - COALESCE((SELECT sum(amount_cents) FROM customer_credit WHERE origin_appointment_id = $1), 0)::int AS cents`,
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
    const services = await this.booking.servicesOf(null, clinic.id, a.id);
    if (!services.length) throw notFound('Procedimento não está mais disponível');
    const starts = new Date(b.starts_at);
    if (Number.isNaN(starts.getTime())) throw badRequest('starts_at inválido');
    if (!(await this.availability.validBlock(clinic, services, starts, { staff: true, ignoreAppointmentId: id }))) {
      throw new ProblemException(HttpStatus.CONFLICT, 'slot_taken', 'Horário indisponível ou sem vaga');
    }
    const ends = new Date(starts.getTime() + services.reduce((t, x) => t + x.duration_min, 0) * 60_000);
    await this.db.tx(async (c) => {
      const cur = (await c.query(`SELECT status FROM appointment WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (cur.status !== 'confirmed') throw conflict('A reserva mudou enquanto você atendia. Atualize a agenda.');
      await this.availability.lockAndCheckCapacity(c, clinic, services, starts, id);
      await c.query(`UPDATE appointment SET starts_at = $2, ends_at = $3, updated_at = now() WHERE id = $1`, [id, starts, ends]);
      await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,'appointment.rescheduled','appointment',$2,$3)`, [
        clinic.id,
        id,
        JSON.stringify({ from: a.starts_at, to: starts.toISOString() }),
      ]);
    });
    await this.contact(u, id, b.reason, 'remarcado', b.note, a.starts_at, starts);
    await audit(this.db, u, 'retention_rescheduled', 'appointment', id, { starts_at: a.starts_at }, { starts_at: starts.toISOString() });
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
    const p = parse(z.object({ from: DAY, to: DAY, clinic_id: UUID.optional() }), q);
    const clinic = await clinicFor(this.db, this.repo, u, p.clinic_id);
    const lo = DateTime.fromISO(p.from, { zone: clinic.timezone }).startOf('day').toJSDate();
    const hi = DateTime.fromISO(p.to, { zone: clinic.timezone }).plus({ days: 1 }).startOf('day').toJSDate();
    const base = `FROM appointment_contact ac JOIN appointment a ON a.id = ac.appointment_id JOIN staff_user su ON su.id = ac.staff_id
                  WHERE a.clinic_id = $1 AND ac.created_at >= $2 AND ac.created_at < $3${onlyOwnBookings(u) ? ' AND a.booked_by_staff_id = $4' : ''}`;
    const args: unknown[] = onlyOwnBookings(u) ? [clinic.id, lo, hi, u.id] : [clinic.id, lo, hi];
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

  /**
   * Retirar um procedimento de uma visita já fechada (atendimento humano, gerente ou administrador).
   * Valor do item = preço do item com o mesmo desconto da visita. Pago no Pix: estorno parcial ou crédito.
   * Pago com crédito: vira crédito. A pagar na clínica: só reduz o valor.
   */
  @Post('appointments/:id/items/:itemId/remove')
  @HttpCode(200)
  @Requires('remover_item')
  async removeItem(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Param('itemId', ParseUUIDPipe) itemId: string, @Body() body: unknown) {
    const b = parse(RemoveItem, body);
    const a = await this.appointment(id, u);
    const result = await this.db.tx(async (c) => {
      const cur = (await c.query(`SELECT * FROM appointment WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (cur.status !== 'confirmed') throw conflict('Só dá para retirar procedimento de reserva confirmada, antes do atendimento.');
      const items = (await c.query(`SELECT * FROM appointment_item WHERE appointment_id = $1 AND removed_at IS NULL FOR UPDATE`, [id])).rows;
      const item = items.find((i: any) => i.id === itemId);
      if (!item) throw notFound('Procedimento não está nesta visita');
      if (items.length < 2) throw new ProblemException(HttpStatus.CONFLICT, 'last_item', 'É o único procedimento da visita. Use remarcar, crédito ou cancelar.');

      const list = cur.list_price_cents || items.reduce((t: number, i: any) => t + i.total_cents, 0);
      const value = Math.min(cur.price_cents, Math.round((item.total_cents * cur.price_cents) / Math.max(list, 1)));
      const pay = (await c.query(`SELECT * FROM payment WHERE appointment_id = $1 AND status IN ('approved', 'partially_refunded') ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [id])).rows[0];
      const refunded = pay ? Number((await c.query(`SELECT COALESCE(sum(amount_cents), 0) AS s FROM refund WHERE payment_id = $1`, [pay.id])).rows[0].s) : 0;
      const credited = Number((await c.query(`SELECT COALESCE(sum(amount_cents), 0) AS s FROM customer_credit WHERE origin_appointment_id = $1`, [id])).rows[0].s);
      const paidOnline = pay ? Math.max(0, pay.amount_cents - refunded - credited) : 0;
      const paidCredit = !pay && cur.paid_with_credit_id;

      let outcome: 'estorno' | 'credito' | 'sem_valor';
      if (paidOnline > 0) outcome = b.outcome ?? 'credito';
      else if (paidCredit) {
        if (b.outcome === 'estorno') throw badRequest('Visita paga com crédito: o valor volta como crédito.');
        outcome = 'credito';
      } else {
        if (b.outcome && b.outcome !== 'sem_valor') throw badRequest('Visita a pagar na clínica: não há valor pago para devolver.');
        outcome = 'sem_valor';
      }
      const back = outcome === 'estorno' ? Math.min(value, paidOnline) : value;

      let refund = null;
      let credit = null;
      if (outcome === 'estorno' && back > 0) refund = await this.booking.partialRefundInTx(c, pay, back, 'item_removed', `refund:item:${itemId}`);
      if (outcome === 'credito' && back > 0) {
        credit = (
          await c.query(
            `INSERT INTO customer_credit (organization_id, customer_id, amount_cents, origin_appointment_id, created_by_staff_id)
             VALUES ($1,$2,$3,$4,$5) RETURNING id, amount_cents`,
            [u.organization_id, a.customer_id, back, id, u.id],
          )
        ).rows[0];
      }
      await c.query(
        `UPDATE appointment_item SET removed_at = now(), removed_by = $2, removed_reason = $3, removed_outcome = $4, removed_value_cents = $5 WHERE id = $1`,
        [itemId, u.id, b.reason, outcome, value],
      );
      await c.query(
        `UPDATE appointment SET price_cents = price_cents - $2, list_price_cents = $3,
                service_id = (SELECT service_id FROM appointment_item WHERE appointment_id = $1 AND removed_at IS NULL ORDER BY created_at LIMIT 1), updated_at = now()
          WHERE id = $1`,
        [id, value, list - item.total_cents],
      );
      await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,'appointment.item_removed','appointment',$2,$3)`, [
        a.clinic_id,
        id,
        JSON.stringify({ service_id: item.service_id, value_cents: value, outcome }),
      ]);
      await audit(c, u, 'remove_item', 'appointment', id, { item_id: itemId, price_cents: cur.price_cents }, { outcome, value_cents: value, back_cents: back, reason: b.reason });
      return { outcome, value_cents: value, refund, credit };
    });
    return { appointment: (await appointmentRows(this.db, 'a.id = $1', [id]))[0], ...result };
  }
}
