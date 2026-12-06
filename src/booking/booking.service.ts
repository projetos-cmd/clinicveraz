import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { DateTime } from 'luxon';
import { PoolClient } from 'pg';
import { AvailabilityRepository } from '../availability/availability.repository';
import { AvailabilityService, depositCents } from '../availability/availability.controller';
import { blockFor } from '../availability/engine';
import { notFound, ProblemException } from '../common/problem';
import { Db } from '../db/db.module';
import { ChargeStatus, PAYMENTS, PaymentProvider } from '../payments/payments';

export interface HoldInput {
  clinic_id: string;
  service_id: string;
  professional_id: string;
  starts_at: string;
  lead_id?: string;
  payment_method: 'pix' | 'credit_card';
  cancel_policy_version: number;
}

type Channel = 'site' | 'whatsapp_agent' | 'reception' | 'professional';

const slotTaken = (detail: string, suggestions: unknown[] = []) =>
  new ProblemException(HttpStatus.CONFLICT, 'slot_taken', detail, { suggestions });
const invalidTransition = (detail: string) => new ProblemException(HttpStatus.CONFLICT, 'invalid_transition', detail);

async function event(c: PoolClient, clinicId: string, type: string, aggregateType: string, aggregateId: string, data: object) {
  await c.query(
    `INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1, $2, $3, $4, $5)`,
    [clinicId, type, aggregateType, aggregateId, data],
  );
}

@Injectable()
export class BookingService {
  private readonly log = new Logger('Booking');

  constructor(
    private readonly db: Db,
    private readonly repo: AvailabilityRepository,
    private readonly availability: AvailabilityService,
    @Inject(PAYMENTS) private readonly payments: PaymentProvider,
  ) {}

  // ------------------------------------------------------------------ leitura
  async view(appointmentId: string, c?: PoolClient) {
    const q = c ?? this.db.pool;
    const a = (
      await q.query(
        `SELECT a.*, s.category AS service_category, s.requires_anamnesis,
                EXISTS (SELECT 1 FROM anamnesis_response r WHERE r.appointment_id = a.id) AS anamnesis_done
           FROM appointment a JOIN service s ON s.id = a.service_id WHERE a.id = $1`,
        [appointmentId],
      )
    ).rows[0];
    if (!a) return null;
    const p = (await q.query(`SELECT * FROM payment WHERE appointment_id = $1 ORDER BY created_at DESC LIMIT 1`, [appointmentId])).rows[0];
    return {
      id: a.id,
      clinic_id: a.clinic_id,
      customer_id: a.customer_id,
      service_id: a.service_id,
      professional_id: a.professional_id,
      starts_at: a.starts_at.toISOString(),
      ends_at: a.ends_at.toISOString(),
      status: a.status,
      channel: a.channel,
      hold_expires_at: a.hold_expires_at ? a.hold_expires_at.toISOString() : null,
      price_cents: a.price_cents,
      deposit_cents: a.deposit_cents,
      anamnesis_pending: a.requires_anamnesis && !a.anamnesis_done,
      external_sync: a.external_sync,
      payment: p
        ? {
            id: p.id,
            kind: p.kind,
            method: p.method,
            amount_cents: p.amount_cents,
            status: p.status,
            expires_at: p.expires_at ? p.expires_at.toISOString() : undefined,
            pix: p.method === 'pix' ? { qr_code: p.pix_qr_code ?? '', qr_code_base64: p.pix_qr_base64 ?? '' } : undefined,
            checkout_url: p.checkout_url ?? undefined,
          }
        : null,
    };
  }

  async viewForCustomer(appointmentId: string, customerId: string) {
    const v = await this.view(appointmentId);
    if (!v || v.customer_id !== customerId) throw notFound('Reserva não encontrada');
    return v;
  }

  // ------------------------------------------------------------- criar hold
  async createHold(customerId: string, input: HoldInput, idempotencyKey: string, channel: Channel) {
    const existing = await this.db.query<{ id: string; customer_id: string }>(
      `SELECT id, customer_id FROM appointment WHERE clinic_id = $1 AND idempotency_key = $2`,
      [input.clinic_id, idempotencyKey],
    );
    if (existing[0]) {
      if (existing[0].customer_id !== customerId) throw invalidTransition('Idempotency-Key já usada por outra reserva');
      return this.view(existing[0].id);
    }

    const clinic = await this.repo.clinic(input.clinic_id);
    if (clinic && input.cancel_policy_version !== clinic.cancel_policy_version) {
      throw new ProblemException(HttpStatus.UNPROCESSABLE_ENTITY, 'cancel_policy_outdated', 'A política de cancelamento mudou. Leia de novo e confirme.', {
        cancel_policy_version: clinic.cancel_policy_version,
      });
    }
    if (!clinic) throw notFound('Clínica não encontrada');
    const service = await this.repo.service(input.clinic_id, input.service_id);
    if (!service) throw notFound('Serviço não encontrado ou não reservável online');

    const starts = new Date(input.starts_at);
    if (Number.isNaN(starts.getTime())) throw new ProblemException(HttpStatus.BAD_REQUEST, 'invalid_request', 'starts_at inválido');
    const day = DateTime.fromJSDate(starts, { zone: clinic.timezone }).toISODate()!;

    // Revalida com o mesmo motor que mostrou o horário.
    const daySlots = await this.availability.slots(clinic, service, day, day);
    const match = daySlots.find((s) => s.professionalId === input.professional_id && Date.parse(s.startsAt) === starts.getTime());
    const suggest = () =>
      daySlots
        .filter((s) => Date.parse(s.startsAt) >= starts.getTime())
        .slice(0, 3)
        .map((s) => ({ starts_at: s.startsAt, ends_at: s.endsAt, professional_id: s.professionalId, professional_name: s.professionalName }));
    if (!match) throw slotTaken('Horário indisponível', suggest());

    if (!this.payments.serverSideMethods.includes(input.payment_method)) {
      throw new ProblemException(HttpStatus.UNPROCESSABLE_ENTITY, 'payment_method_unavailable', 'Forma de pagamento indisponível no momento; use Pix');
    }

    const price = service.price_cents;
    const amount = depositCents(price, clinic.deposit_pct);
    const ends = new Date(starts.getTime() + service.duration_min * 60_000);
    const block = blockFor(starts, {
      durationMin: service.duration_min,
      bufferBeforeMin: service.buffer_before_min,
      bufferAfterMin: service.buffer_after_min,
    });
    const range = `[${new Date(block.start).toISOString()},${new Date(block.end).toISOString()})`;

    try {
      return await this.db.tx(async (c) => {
        const customer = (await c.query(`SELECT name, phone_e164, email FROM customer WHERE id = $1`, [customerId])).rows[0];
        if (!customer) throw notFound('Cliente não encontrado');
        if (this.payments.requiresPayerEmail && !customer.email) {
          throw new ProblemException(HttpStatus.UNPROCESSABLE_ENTITY, 'payer_email_required', 'Informe um e-mail para pagar pelo Mercado Pago');
        }

        const a = (
          await c.query<{ id: string; hold_expires_at: Date }>(
            `INSERT INTO appointment (clinic_id, customer_id, service_id, professional_id, starts_at, ends_at, status, channel,
                                      hold_expires_at, price_cents, deposit_cents, idempotency_key, cancel_policy_version)
             VALUES ($1, $2, $3, $4, $5, $6, 'hold', $7, now() + ($8 || ' minutes')::interval, $9, $10, $11, $12)
             RETURNING id, hold_expires_at`,
            [input.clinic_id, customerId, service.id, input.professional_id, starts, ends, channel, clinic.hold_ttl_minutes, price, amount, idempotencyKey, input.cancel_policy_version],
          )
        ).rows[0];

        // Trava no banco: o EXCLUDE de appointment_slot recusa sobreposição (23P01).
        await c.query(
          `INSERT INTO appointment_slot (appointment_id, clinic_id, resource_type, resource_id, during) VALUES ($1, $2, 'professional', $3, $4)`,
          [a.id, input.clinic_id, input.professional_id, range],
        );
        for (const rid of match.resourceIds) {
          await c.query(
            `INSERT INTO appointment_slot (appointment_id, clinic_id, resource_type, resource_id, during)
             SELECT $1, $2, type, id, $4 FROM resource WHERE id = $3`,
            [a.id, input.clinic_id, rid, range],
          );
        }

        const p = (
          await c.query<{ id: string }>(
            `INSERT INTO payment (clinic_id, appointment_id, kind, method, amount_cents, status, provider, expires_at, idempotency_key)
             VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8) RETURNING id`,
            [input.clinic_id, a.id, clinic.deposit_pct === 100 ? 'full' : 'deposit', input.payment_method, amount, this.payments.name, a.hold_expires_at, `appt:${a.id}`],
          )
        ).rows[0];

        const charge = await this.createChargeOr502({
          amountCents: amount,
          method: input.payment_method,
          expiresAt: a.hold_expires_at,
          description: `Agendamento ${clinic.name}`,
          idempotencyKey: p.id,
          payer: { name: customer.name, phoneE164: customer.phone_e164, email: customer.email },
          externalReference: p.id,
        });
        await c.query(
          `UPDATE payment SET provider_ref = $2, pix_qr_code = $3, pix_qr_base64 = $4, checkout_url = $5, updated_at = now() WHERE id = $1`,
          [p.id, charge.providerRef, charge.pixQrCode ?? null, charge.pixQrBase64 || null, charge.checkoutUrl ?? null],
        );

        if (input.lead_id) {
          await c.query(`UPDATE lead SET stage = 'hold_created', updated_at = now() WHERE id = $1 AND customer_id = $2`, [input.lead_id, customerId]);
        }
        await event(c, input.clinic_id, 'appointment.held', 'appointment', a.id, { service_category: service.category, value_cents: amount, channel });
        return this.view(a.id, c);
      });
    } catch (e: any) {
      if (e?.code === '23P01') throw slotTaken('Esse horário acabou de ser reservado', suggest().filter((s) => s.starts_at !== match.startsAt));
      throw e;
    }
  }

  private async createChargeOr502(input: Parameters<PaymentProvider['createCharge']>[0]) {
    try {
      return await this.payments.createCharge(input);
    } catch (e) {
      this.log.error(`Falha ao criar cobrança: ${(e as Error).message}`);
      throw new ProblemException(HttpStatus.BAD_GATEWAY, 'payment_gateway_error', 'Não foi possível gerar a cobrança agora. Tente de novo em instantes.');
    }
  }

  /** Consulta no gateway as cobranças pendentes (substitui/complementa o webhook). */
  async pollPending(limit = 50): Promise<number> {
    if (this.payments.name === 'fake') return 0;
    const rows = await this.db.query<{ provider_ref: string }>(
      `SELECT provider_ref FROM payment
        WHERE status = 'pending' AND provider = $1 AND provider_ref IS NOT NULL AND created_at > now() - interval '2 days'
        ORDER BY created_at LIMIT $2`,
      [this.payments.name, limit],
    );
    let changed = 0;
    for (const r of rows) {
      try {
        const st = await this.payments.getStatus(r.provider_ref);
        if (st === 'approved' || st === 'rejected') {
          await this.applyPaymentStatus(r.provider_ref, st);
          changed++;
        }
      } catch (e) {
        this.log.warn(`Consulta de ${r.provider_ref} falhou: ${(e as Error).message}`);
      }
    }
    return changed;
  }

  // -------------------------------------------------- aviso de pagamento
  /** Aplica o status do gateway. Idempotente: pode ser chamado várias vezes. */
  async applyPaymentStatus(providerRef: string, status: ChargeStatus) {
    return this.db.tx(async (c) => {
      const p = (await c.query(`SELECT * FROM payment WHERE provider_ref = $1 FOR UPDATE`, [providerRef])).rows[0];
      if (!p) throw notFound('Pagamento não encontrado');
      const a = (await c.query(`SELECT * FROM appointment WHERE id = $1 FOR UPDATE`, [p.appointment_id])).rows[0];

      if (status === 'rejected' && p.status === 'pending') {
        await c.query(`UPDATE payment SET status = 'rejected', updated_at = now() WHERE id = $1`, [p.id]);
        await event(c, a.clinic_id, 'payment.failed', 'payment', p.id, {});
        return this.view(a.id, c);
      }
      if (status !== 'approved' || p.status === 'approved' || p.status === 'refunded') return this.view(a.id, c);

      await c.query(`UPDATE payment SET status = 'approved', approved_at = now(), updated_at = now() WHERE id = $1`, [p.id]);
      await event(c, a.clinic_id, 'payment.succeeded', 'payment', p.id, { value_cents: p.amount_cents });

      if (a.status === 'hold') {
        await c.query(`UPDATE appointment SET status = 'confirmed', updated_at = now() WHERE id = $1`, [a.id]);
        await event(c, a.clinic_id, 'appointment.confirmed', 'appointment', a.id, { value_cents: p.amount_cents, channel: a.channel });
        await this.convertLead(c, a);
      } else if (a.status === 'expired') {
        // Pagou depois do prazo: tenta recuperar o horário; se outro pegou, estorna.
        await c.query('SAVEPOINT late');
        try {
          await c.query(`UPDATE appointment_slot SET active = true WHERE appointment_id = $1`, [a.id]);
          await c.query(`UPDATE appointment SET status = 'confirmed', updated_at = now() WHERE id = $1`, [a.id]);
          await c.query('RELEASE SAVEPOINT late');
          await event(c, a.clinic_id, 'appointment.confirmed', 'appointment', a.id, { value_cents: p.amount_cents, late_payment: true });
          await this.convertLead(c, a);
        } catch (e: any) {
          if (e?.code !== '23P01') throw e;
          await c.query('ROLLBACK TO SAVEPOINT late');
          await this.refundInTx(c, p, 'late_payment');
          this.log.warn(`Pagamento atrasado estornado: horário de ${a.id} já foi ocupado`);
        }
      } else {
        // Cancelada ou em outro estado: dinheiro não pode ficar parado.
        await this.refundInTx(c, p, 'payment_after_cancel');
      }
      return this.view(a.id, c);
    });
  }

  private async convertLead(c: PoolClient, a: { customer_id: string; clinic_id: string }) {
    await c.query(
      `UPDATE lead SET stage = 'converted', updated_at = now() WHERE customer_id = $1 AND clinic_id = $2 AND stage IN ('captured','hold_created')`,
      [a.customer_id, a.clinic_id],
    );
  }

  private async refundInTx(c: PoolClient, p: any, reason: string) {
    const r = await this.payments.refund(p.provider_ref, p.amount_cents);
    const refund = (
      await c.query(
        `INSERT INTO refund (payment_id, amount_cents, reason, status, provider_ref) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, payment_id, amount_cents, status, reason`,
        [p.id, p.amount_cents, reason, r.status, r.providerRef],
      )
    ).rows[0];
    await c.query(`UPDATE payment SET status = 'refunded', updated_at = now() WHERE id = $1`, [p.id]);
    const clinicId = (await c.query(`SELECT clinic_id FROM payment WHERE id = $1`, [p.id])).rows[0].clinic_id;
    await event(c, clinicId, 'payment.refunded', 'payment', p.id, { value_cents: p.amount_cents, reason });
    return refund;
  }

  // ----------------------------------------------------------- expiração
  async expireHolds(now = new Date()): Promise<number> {
    return this.db.tx(async (c) => {
      const due = (
        await c.query<{ id: string; clinic_id: string; customer_id: string }>(
          `SELECT id, clinic_id, customer_id FROM appointment
            WHERE status = 'hold' AND hold_expires_at < $1
            FOR UPDATE SKIP LOCKED`,
          [now],
        )
      ).rows;
      for (const a of due) {
        await c.query(`UPDATE appointment SET status = 'expired', updated_at = now() WHERE id = $1`, [a.id]);
        await c.query(`UPDATE appointment_slot SET active = false WHERE appointment_id = $1`, [a.id]);
        await c.query(`UPDATE payment SET status = 'expired', updated_at = now() WHERE appointment_id = $1 AND status = 'pending'`, [a.id]);
        await c.query(
          `UPDATE lead SET stage = 'abandoned', updated_at = now() WHERE customer_id = $1 AND clinic_id = $2 AND stage = 'hold_created'`,
          [a.customer_id, a.clinic_id],
        );
        await event(c, a.clinic_id, 'appointment.hold_expired', 'appointment', a.id, {});
        await event(c, a.clinic_id, 'slot.released', 'appointment', a.id, { reason: 'hold_expired' });
      }
      return due.length;
    });
  }

  // ----------------------------------------------------------- cancelar
  /**
   * A cliente só desiste de reserva ainda não paga. Reserva paga é cancelada ou remarcada
   * pela equipe, no WhatsApp, onde há chance de manter a venda.
   */
  async cancelByCustomer(appointmentId: string, customerId: string, reason?: string) {
    const a = (await this.db.query<{ status: string; customer_id: string; clinic_id: string }>(`SELECT status, customer_id, clinic_id FROM appointment WHERE id = $1`, [appointmentId]))[0];
    if (!a || a.customer_id !== customerId) throw notFound('Reserva não encontrada');
    if (a.status !== 'hold') {
      const c = await this.repo.clinic(a.clinic_id);
      throw new ProblemException(HttpStatus.CONFLICT, 'cancel_via_whatsapp', 'Para remarcar ou cancelar, fale com a nossa equipe pelo WhatsApp.', {
        whatsapp_e164: c?.whatsapp_e164 ?? null,
      });
    }
    return this.cancel(appointmentId, { customerId }, reason);
  }

  async cancel(appointmentId: string, by: { customerId?: string; staff?: boolean }, reason?: string) {
    return this.db.tx(async (c) => {
      const a = (await c.query(`SELECT * FROM appointment WHERE id = $1 FOR UPDATE`, [appointmentId])).rows[0];
      if (!a || (by.customerId && a.customer_id !== by.customerId)) throw notFound('Reserva não encontrada');
      if (!['hold', 'confirmed'].includes(a.status)) throw invalidTransition(`Reserva em status ${a.status} não pode ser cancelada`);

      const clinic = (await c.query(`SELECT refund_on_cancel FROM clinic WHERE id = $1`, [a.clinic_id])).rows[0];
      await c.query(
        `UPDATE appointment SET status = 'canceled', canceled_by = $2, cancel_reason = $3, updated_at = now() WHERE id = $1`,
        [a.id, by.staff ? 'clinic' : 'customer', reason ?? null],
      );
      await c.query(`UPDATE appointment_slot SET active = false WHERE appointment_id = $1`, [a.id]);

      let refund = null;
      const p = (await c.query(`SELECT * FROM payment WHERE appointment_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [a.id])).rows[0];
      if (p?.status === 'pending') {
        await c.query(`UPDATE payment SET status = 'expired', updated_at = now() WHERE id = $1`, [p.id]);
        if (p.provider_ref) await this.payments.cancelCharge(p.provider_ref);
      } else if (p?.status === 'approved' && clinic.refund_on_cancel) {
        refund = await this.refundInTx(c, p, by.staff ? 'clinic_cancel' : 'customer_cancel');
      }
      await event(c, a.clinic_id, 'appointment.canceled', 'appointment', a.id, { by: by.staff ? 'clinic' : 'customer', refunded: !!refund });
      await event(c, a.clinic_id, 'slot.released', 'appointment', a.id, { reason: 'canceled' });
      return { appointment: await this.view(a.id, c), refund };
    });
  }
}
