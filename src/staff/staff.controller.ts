import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Module, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { DateTime } from 'luxon';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AvailabilityModule, AvailabilityService, blockView } from '../availability/availability.controller';
import { AvailabilityRepository, ClinicRow } from '../availability/availability.repository';
import { BookingModule } from '../booking/booking.controller';
import { BookingService, insertItems } from '../booking/booking.service';
import { ProblemException, badRequest, notFound } from '../common/problem';
import { Db } from '../db/db.module';
import { StaffRetentionController } from './staff-retention.controller';
import { StaffUnitsController } from './staff-units.controller';
import { DAY, PHONE, ROLE, UUID, appointmentRows, audit, clinicFor, conflict, parse } from './staff-common';
import {
  DISCOUNT_CAP,
  onlyOwnBookings,
  seesClinic,
  PASSWORD_RULE,
  ROLE_LABEL,
  Requires,
  STAFF_TOKEN_TTL,
  Staff,
  StaffGuard,
  StaffUser,
  checkPassword,
  hashPassword,
  issueStaffToken,
  permissionsOf,
  validPassword,
} from './staff-auth';

// ================================================================== login e conta
const Login = z.object({ email: z.string().email(), password: z.string().min(1).max(200) });
const NewPassword = z.object({ current_password: z.string().min(1), new_password: z.string() });

@Controller('staff')
export class StaffAuthController {
  constructor(
    private readonly db: Db,
    private readonly repo: AvailabilityRepository,
  ) {}

  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown) {
    const { email, password } = parse(Login, body);
    const u = (
      await this.db.query<StaffUser & { password_hash: string; active: boolean; locked_until: Date | null; failed_logins: number }>(
        `SELECT * FROM staff_user WHERE lower(email) = lower($1)`,
        [email],
      )
    )[0];
    const denied = () => new ProblemException(HttpStatus.UNAUTHORIZED, 'unauthorized', 'E-mail ou senha incorretos');
    if (!u || !u.active) {
      await hashPassword(password); // mesmo custo de tempo, não revela se o e-mail existe
      throw denied();
    }
    if (u.locked_until && u.locked_until > new Date()) {
      throw new ProblemException(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited', 'Muitas tentativas. Tente de novo em 15 minutos.');
    }
    if (!(await checkPassword(password, u.password_hash))) {
      await this.db.query(
        `UPDATE staff_user SET failed_logins = failed_logins + 1,
                locked_until = CASE WHEN failed_logins + 1 >= 5 THEN now() + interval '15 minutes' END WHERE id = $1`,
        [u.id],
      );
      throw denied();
    }
    await this.db.query(`UPDATE staff_user SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1`, [u.id]);
    return { access_token: issueStaffToken(u.id, u.organization_id), expires_in: STAFF_TOKEN_TTL, user: await this.profile(u) };
  }

  private async profile(u: StaffUser) {
    const clinics = await this.db.query<{ id: string; name: string; timezone: string }>(
      `SELECT id, name, timezone FROM clinic WHERE organization_id = $1 AND archived_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2)) ORDER BY created_at`,
      [u.organization_id, u.clinic_ids?.length ? u.clinic_ids : null],
    );
    return {
      id: u.id, name: u.name, email: u.email, role: u.role, role_label: ROLE_LABEL[u.role], permissions: permissionsOf(u.role),
      discount_cap_pct: DISCOUNT_CAP[u.role], clinics, clinic_ids: u.clinic_ids ?? [], only_own_bookings: onlyOwnBookings(u),
      features: { financeiro: process.env.FINANCEIRO !== 'off', site: process.env.PUBLIC_SITE !== 'off' },
    };
  }

  @Get('me')
  @UseGuards(StaffGuard)
  @Requires()
  me(@Staff() u: StaffUser) {
    return this.profile(u);
  }

  @Post('me/password')
  @HttpCode(200)
  @UseGuards(StaffGuard)
  @Requires()
  async changePassword(@Staff() u: StaffUser, @Body() body: unknown) {
    const b = parse(NewPassword, body);
    if (!validPassword(b.new_password)) throw badRequest(PASSWORD_RULE);
    const row = (await this.db.query<{ password_hash: string }>(`SELECT password_hash FROM staff_user WHERE id = $1`, [u.id]))[0];
    if (!(await checkPassword(b.current_password, row.password_hash))) throw new ProblemException(HttpStatus.UNAUTHORIZED, 'unauthorized', 'Senha atual incorreta');
    await this.db.query(`UPDATE staff_user SET password_hash = $2, updated_at = now() WHERE id = $1`, [u.id, await hashPassword(b.new_password)]);
    await audit(this.db, u, 'change_password', 'staff_user', u.id, null, null);
    return { ok: true };
  }
}

// ================================================================== procedimentos
const ServiceInput = z.object({
  name: z.string().trim().min(2).max(120),
  category: z.string().trim().min(2).max(40).default('estetica'),
  duration_min: z.number().int().min(5).max(600).default(30),
  buffer_before_min: z.number().int().min(0).max(120).default(0),
  buffer_after_min: z.number().int().min(0).max(120).default(0),
  price_cents: z.number().int().min(0).max(100_000_00).default(0), // uso interno: sem valor
  bookable_online: z.boolean().default(false),
  requires_anamnesis: z.boolean().default(true),
  capacity_per_block: z.number().int().min(1).max(50).default(3),
  unit_label: z.enum(['ml']).default('ml'),
  min_qty: z.number().int().min(1).max(20).default(1),
  max_qty: z.number().int().min(1).max(20).default(1),
  short_benefit: z.string().trim().max(90).nullable().optional(),
  objectives: z.array(z.string().trim().min(2).max(40)).max(10).default([]),
  info_session: z.string().trim().max(60).nullable().optional(),
  info_result: z.string().trim().max(60).nullable().optional(),
  info_recovery: z.string().trim().max(60).nullable().optional(),
  info_comfort: z.string().trim().max(60).nullable().optional(),
}).refine((x) => x.max_qty >= x.min_qty, { message: 'quantidade máxima menor que a mínima', path: ['max_qty'] });

const info = (b: z.infer<typeof ServiceInput>) => [b.info_session || null, b.info_result || null, b.info_recovery || null, b.info_comfort || null];

/** A ficha é igual em todas as unidades: replica para o mesmo procedimento (mesmo nome) nas outras unidades. Preço e vagas continuam por unidade. */
async function syncFicha(c: PoolClient, id: string, b: z.infer<typeof ServiceInput>) {
  await c.query(
    `UPDATE service SET info_session=$2, info_result=$3, info_recovery=$4, info_comfort=$5, updated_at=now()
      WHERE id <> $1 AND archived_at IS NULL AND lower(name) = lower($6)`,
    [id, ...info(b), b.name],
  );
}

@Controller('staff')
@UseGuards(StaffGuard)
@Requires('catalogo')
export class StaffCatalogController {
  constructor(
    private readonly db: Db,
    private readonly repo: AvailabilityRepository,
  ) {}

  private async list(clinicId: string, id?: string) {
    return this.db.query(
      `SELECT s.id, s.name, s.category, s.duration_min, s.buffer_before_min, s.buffer_after_min, s.price_cents,
              s.bookable_online, s.requires_anamnesis, s.capacity_per_block, s.unit_label, s.min_qty, s.max_qty, s.short_benefit, s.objectives,
              s.info_session, s.info_result, s.info_recovery, s.info_comfort,
              s.updated_at
         FROM service s WHERE s.clinic_id = $1 AND s.archived_at IS NULL AND ($2::uuid IS NULL OR s.id = $2) ORDER BY s.name`,
      [clinicId, id ?? null],
    );
  }

  @Get('professionals')
  @Requires()
  async professionals(@Staff() u: StaffUser, @Query('clinic_id') clinicId?: string) {
    const clinic = await clinicFor(this.db, this.repo, u, clinicId);
    return {
      data: await this.db.query(
        `SELECT p.id, p.name FROM professional p JOIN clinic_professional cp ON cp.professional_id = p.id AND cp.clinic_id = $1 WHERE p.active ORDER BY p.name`,
        [clinic.id],
      ),
    };
  }

  @Get('services')
  @Requires()
  async services(@Staff() u: StaffUser, @Query('clinic_id') clinicId?: string) {
    const clinic = await clinicFor(this.db, this.repo, u, clinicId);
    return { data: await this.list(clinic.id) };
  }

  @Post('services')
  async create(@Staff() u: StaffUser, @Body() body: unknown, @Query('clinic_id') clinicId?: string) {
    const b = parse(ServiceInput, body);
    const clinic = await clinicFor(this.db, this.repo, u, clinicId);
    const id = await this.db.tx(async (c) => {
      const s = (
        await c.query<{ id: string }>(
          `INSERT INTO service (clinic_id, name, category, duration_min, buffer_before_min, buffer_after_min, price_cents, bookable_online, requires_anamnesis, capacity_per_block,
                                 unit_label, min_qty, max_qty, short_benefit, objectives, info_session, info_result, info_recovery, info_comfort)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
          [clinic.id, b.name, b.category, b.duration_min, b.buffer_before_min, b.buffer_after_min, b.price_cents, b.bookable_online, b.requires_anamnesis, b.capacity_per_block,
           b.unit_label, b.min_qty, b.max_qty, b.short_benefit ?? null, b.objectives, ...info(b)],
        )
      ).rows[0];
      await syncFicha(c, s.id, b);
      await audit(c, u, 'create_service', 'service', s.id, null, b);
      return s.id;
    });
    return (await this.list(clinic.id, id))[0];
  }

  @Patch('services/:id')
  async update(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @Query('clinic_id') clinicId?: string) {
    const clinic = await clinicFor(this.db, this.repo, u, clinicId);
    const before = (await this.list(clinic.id, id))[0] as z.infer<typeof ServiceInput> | undefined;
    if (!before) throw notFound('Procedimento não encontrado');
    const b = parse(ServiceInput, { ...before, ...(body as object) });
    await this.db.tx(async (c) => {
      await c.query(
        `UPDATE service SET name=$2, category=$3, duration_min=$4, buffer_before_min=$5, buffer_after_min=$6, price_cents=$7,
                bookable_online=$8, requires_anamnesis=$9, capacity_per_block=$10, unit_label=$11, min_qty=$12, max_qty=$13, short_benefit=$14, objectives=$15,
                info_session=$16, info_result=$17, info_recovery=$18, info_comfort=$19, updated_at=now() WHERE id=$1`,
        [id, b.name, b.category, b.duration_min, b.buffer_before_min, b.buffer_after_min, b.price_cents, b.bookable_online, b.requires_anamnesis, b.capacity_per_block,
         b.unit_label, b.min_qty, b.max_qty, b.short_benefit ?? null, b.objectives, ...info(b)],
      );
      await syncFicha(c, id, b);
      await audit(c, u, 'update_service', 'service', id, before, b);
    });
    return (await this.list(clinic.id, id))[0];
  }

  /** Remover = arquivar: sai do site e do painel; reservas já feitas continuam valendo pelo preço da época. */
  @Delete('services/:id')
  @HttpCode(204)
  async remove(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Query('clinic_id') clinicId?: string) {
    const clinic = await clinicFor(this.db, this.repo, u, clinicId);
    const before = (await this.list(clinic.id, id))[0];
    if (!before) throw notFound('Procedimento não encontrado');
    await this.db.query(`UPDATE service SET archived_at = now(), bookable_online = false, updated_at = now() WHERE id = $1`, [id]);
    await audit(this.db, u, 'archive_service', 'service', id, before, null);
  }
}

// ================================================================== reservas pela equipe e agenda
const StaffBooking = z.object({
  service_id: UUID.optional(),
  quantity: z.number().int().min(1).max(20).optional(),
  items: z.array(z.object({ service_id: UUID, quantity: z.number().int().min(1).max(20) })).min(1).max(10).optional(),
  beneficiary: z.object({ name: z.string().trim().min(2).max(120), phone_e164: PHONE }).optional(),
  starts_at: z.string().min(10),
  customer: z.object({ name: z.string().trim().min(2).max(120), phone_e164: PHONE, email: z.string().email().optional().or(z.literal('').transform(() => undefined)) }),
  /** Desconto manual: limite por cargo e motivo obrigatório. Substitui o antigo "valor combinado". */
  discount: z.object({ cents: z.number().int().min(1).max(100_000_00), reason: z.string().trim().min(3).max(300) }).optional(),
  notes: z.string().trim().max(500).optional(),
  credit_id: UUID.optional(),
}).strict();
const StatusChange = z.object({
  status: z.enum(['in_service', 'completed', 'no_show', 'canceled']),
  reason: z.string().trim().max(300).optional(),
  professional_id: UUID.optional(), // quem aplicou (ao concluir)
});
const ALLOWED: Record<string, string[]> = { in_service: ['confirmed'], completed: ['confirmed', 'in_service'], no_show: ['confirmed'] };

@Controller('staff')
@UseGuards(StaffGuard)
export class StaffAgendaController {
  constructor(
    private readonly db: Db,
    private readonly repo: AvailabilityRepository,
    private readonly availability: AvailabilityService,
    private readonly booking: BookingService,
  ) {}

  @Get('availability')
  @Requires('reservar')
  async slots(@Staff() u: StaffUser, @Query() q: Record<string, string>) {
    const p = parse(z.object({ service_id: UUID.optional(), service_ids: z.string().optional(), from: DAY, to: DAY, clinic_id: UUID.optional() }), q);
    const clinic = await clinicFor(this.db, this.repo, u, p.clinic_id);
    const ids = [...new Set([p.service_id, ...(p.service_ids ?? '').split(',')].map((x) => x?.trim()).filter(Boolean) as string[])];
    if (!ids.length) throw badRequest('Informe o procedimento');
    const service = [];
    for (const id of ids) {
      const sv = await this.repo.serviceForStaff(clinic.id, id);
      if (!sv) throw notFound('Procedimento não encontrado');
      service.push(sv);
    }
    if (DateTime.fromISO(p.to).diff(DateTime.fromISO(p.from), 'days').days > 31) throw badRequest('Período máximo de 31 dias');
    // A equipe pode encaixar sem a antecedência mínima do site; as vagas do bloco valem igual.
    const blocks = await this.availability.blocks(clinic, service, p.from, p.to, { staff: true });
    return { timezone: clinic.timezone, slots: blocks.map((b) => ({ ...blockView(b), unit_left: b.unitLeft, service_left: b.serviceLeft })) };
  }

  /** Reserva sem pagamento online: entra confirmada, com pagamento na clínica. */
  @Post('appointments')
  @Requires('reservar')
  async book(@Staff() u: StaffUser, @Body() body: unknown, @Headers('idempotency-key') key?: string, @Query('clinic_id') clinicId?: string) {
    if (!key || key.length < 8) throw badRequest('Cabeçalho Idempotency-Key obrigatório');
    const b = parse(StaffBooking, body);
    const clinic = await clinicFor(this.db, this.repo, u, clinicId);
    const dup = (await this.db.query<{ id: string }>(`SELECT id FROM appointment WHERE clinic_id = $1 AND idempotency_key = $2`, [clinic.id, key]))[0];
    if (dup) return this.one(dup.id);

    const lines = b.items ?? (b.service_id ? [{ service_id: b.service_id, quantity: b.quantity ?? 0 }] : []);
    const { services, items, total } = await this.booking.priceCart(clinic.id, lines, true);
    const service = services[0];
    const starts = new Date(b.starts_at);
    if (Number.isNaN(starts.getTime())) throw badRequest('starts_at inválido');
    if (!(await this.availability.validBlock(clinic, services, starts, { staff: true }))) {
      throw new ProblemException(HttpStatus.CONFLICT, 'slot_taken', 'Horário indisponível ou sem vaga');
    }
    const ends = new Date(starts.getTime() + services.reduce((t, x) => t + x.duration_min, 0) * 60_000);
    const discount = b.discount?.cents ?? 0;
    const cap = DISCOUNT_CAP[u.role];
    if (discount > total) throw badRequest('Desconto maior que o valor da visita');
    if (cap !== null && discount > Math.floor((total * cap) / 100)) {
      throw new ProblemException(HttpStatus.FORBIDDEN, 'discount_over_limit', cap === 0
        ? 'Seu cargo não dá desconto. Peça para a gerência.'
        : `Seu limite de desconto é ${cap}% (${(Math.floor((total * cap) / 100) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}).`);
    }
    const price = total - discount;

    try {
      const id = await this.db.tx(async (c) => {
        // As reservas da equipe contam nas mesmas vagas do bloco.
        await this.availability.lockAndCheckCapacity(c, clinic, services, starts);
        const cust = (
          await c.query<{ id: string }>(
            `INSERT INTO customer (organization_id, name, phone_e164, email) VALUES ($1, $2, $3, $4)
             ON CONFLICT (organization_id, phone_e164) DO UPDATE SET email = COALESCE(customer.email, EXCLUDED.email), updated_at = now()
             RETURNING id`,
            [u.organization_id, b.customer.name, b.customer.phone_e164, b.customer.email ?? null],
          )
        ).rows[0];
        // Consentimento de atendimento colhido pela equipe (registrado com quem colheu).
        await c.query(
          `INSERT INTO consent (customer_id, purpose, terms_version, evidence)
           SELECT $1, 'service', 'equipe-v1', $2 WHERE NOT EXISTS (SELECT 1 FROM consent WHERE customer_id = $1 AND purpose = 'service' AND revoked_at IS NULL)`,
          [cust.id, JSON.stringify({ channel: 'staff', staff_id: u.id })],
        );
        // Crédito de uma reserva anterior: tem de ser desta cliente e ainda não usado.
        let credit: { id: string; amount_cents: number } | undefined;
        if (b.credit_id) {
          credit = (
            await c.query<{ id: string; amount_cents: number }>(
              `SELECT id, amount_cents FROM customer_credit WHERE id = $1 AND customer_id = $2 AND used_at IS NULL
                  AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE`,
              [b.credit_id, cust.id],
            )
          ).rows[0];
          if (!credit) throw conflict('Crédito indisponível para esta cliente');
        }
        const a = (
          await c.query<{ id: string }>(
            `INSERT INTO appointment (clinic_id, customer_id, service_id, starts_at, ends_at, status, channel,
                                      price_cents, deposit_cents, idempotency_key, booked_by_staff_id, payment_at_clinic, notes, paid_with_credit_id,
                                      beneficiary_name, beneficiary_phone_e164, list_price_cents, discount_cents, discount_reason, discount_by)
             VALUES ($1,$2,$3,$4,$5,'confirmed','reception',$6,0,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
            [clinic.id, cust.id, service.id, starts, ends, price, key, u.id, !credit || credit.amount_cents < price, b.notes ?? null, credit?.id ?? null,
             b.beneficiary?.name ?? null, b.beneficiary?.phone_e164 ?? null, total, discount, b.discount?.reason ?? null, discount ? u.id : null],
          )
        ).rows[0];
        await insertItems(c, a.id, items);
        if (credit) await c.query(`UPDATE customer_credit SET used_at = now(), used_appointment_id = $2 WHERE id = $1`, [credit.id, a.id]);
        await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,'appointment.confirmed','appointment',$2,$3)`, [
          clinic.id,
          a.id,
          JSON.stringify({ channel: 'staff', payment_at_clinic: true }),
        ]);
        await audit(c, u, 'staff_booking', 'appointment', a.id, null, { items, starts_at: starts.toISOString(), price_cents: price, list_price_cents: total, discount_cents: discount, discount_reason: b.discount?.reason ?? null });
        return a.id;
      });
      return this.one(id);
    } catch (e: any) {
      throw e;
    }
  }

  async rows(where: string, args: unknown[]) {
    return appointmentRows(this.db, where, args);
  }
  async one(id: string) {
    return (await this.rows('a.id = $1', [id]))[0];
  }

  /** Visão macro da agenda: todas as reservas do período, de todas as profissionais. */
  @Get('agenda')
  @Requires('agenda')
  async agenda(@Staff() u: StaffUser, @Query() q: Record<string, string>) {
    const p = parse(z.object({ from: DAY, to: DAY, clinic_id: UUID.optional() }), q);
    const clinic = await clinicFor(this.db, this.repo, u, p.clinic_id);
    const lo = DateTime.fromISO(p.from, { zone: clinic.timezone }).startOf('day');
    const hi = DateTime.fromISO(p.to, { zone: clinic.timezone }).plus({ days: 1 }).startOf('day');
    if (hi <= lo) throw badRequest('A data final precisa ser igual ou depois da inicial');
    if (hi.diff(lo, 'days').days > 42) throw badRequest('Período máximo de 6 semanas');
    const [hours, closures, data] = await Promise.all([
      this.repo.hours(clinic.id),
      this.db.query(
        `SELECT id, lower(during) AS starts_at, upper(during) AS ends_at, reason, (SELECT name FROM staff_user WHERE id = created_by) AS by
           FROM clinic_closure WHERE clinic_id = $1 AND during && tstzrange($2, $3) ORDER BY lower(during)`,
        [clinic.id, lo.toJSDate(), hi.toJSDate()],
      ),
      onlyOwnBookings(u)
        ? this.rows(`a.clinic_id = $1 AND a.starts_at >= $2 AND a.starts_at < $3 AND a.status <> 'expired' AND a.booked_by_staff_id = $4`, [clinic.id, lo.toJSDate(), hi.toJSDate(), u.id])
        : this.rows(`a.clinic_id = $1 AND a.starts_at >= $2 AND a.starts_at < $3 AND a.status <> 'expired'`, [clinic.id, lo.toJSDate(), hi.toJSDate()]),
    ]);
    return {
      clinic: { id: clinic.id, name: clinic.name, timezone: clinic.timezone, block_minutes: clinic.block_minutes, unit_capacity_per_block: clinic.unit_capacity_per_block },
      hours,
      closures,
      data,
    };
  }

  @Post('appointments/:id/status')
  @HttpCode(200)
  @Requires('operar_agenda')
  async status(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(StatusChange, body);
    const a = (await this.db.query<{ id: string; status: string; clinic_id: string }>(
      `SELECT a.id, a.status, a.clinic_id FROM appointment a JOIN clinic c ON c.id = a.clinic_id WHERE a.id = $1 AND c.organization_id = $2`,
      [id, u.organization_id],
    ))[0];
    if (!a || !seesClinic(u, a.clinic_id)) throw notFound('Reserva não encontrada');
    if (b.status === 'canceled') {
      const r = await this.booking.cancel(id, { staff: true }, b.reason ?? 'cancelada pela clínica');
      await audit(this.db, u, 'cancel_appointment', 'appointment', id, { status: a.status }, { status: 'canceled', refund: r.refund ? 'sim' : 'não' });
      return { appointment: await this.one(id), refund: r.refund ?? null };
    }
    if (!ALLOWED[b.status].includes(a.status)) throw new ProblemException(HttpStatus.CONFLICT, 'invalid_transition', `Não dá para ir de ${a.status} para ${b.status}`);
    if (b.professional_id) {
      if (b.status !== 'completed') throw badRequest('Quem aplicou só é informado ao concluir');
      const ok = await this.db.query(`SELECT 1 FROM clinic_professional WHERE clinic_id = $1 AND professional_id = $2`, [a.clinic_id, b.professional_id]);
      if (!ok.length) throw badRequest('Profissional não pertence a esta unidade');
    }
    await this.db.tx(async (c) => {
      if (b.professional_id) await c.query(`UPDATE appointment SET professional_id = $2 WHERE id = $1`, [id, b.professional_id]);
      // Check-in marca a ordem de chegada real.
      await c.query(
        `UPDATE appointment SET status = $2, checked_in_at = CASE WHEN $3 THEN now() ELSE checked_in_at END, updated_at = now() WHERE id = $1`,
        [id, b.status, b.status === 'in_service'],
      );
      if (b.status === 'no_show') await c.query(`UPDATE appointment_slot SET active = false WHERE appointment_id = $1`, [id]);
      await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,$2,'appointment',$3,'{}')`, [a.clinic_id, `appointment.${b.status}`, id]);
      await audit(c, u, 'appointment_status', 'appointment', id, { status: a.status }, { status: b.status, professional_id: b.professional_id ?? null });
    });
    return { appointment: await this.one(id) };
  }
}

// ================================================================== equipe (só administrador)
const CLINIC_IDS = z.array(UUID).max(50);
const NewUser = z.object({ name: z.string().trim().min(2).max(120), email: z.string().email(), role: ROLE, password: z.string(), clinic_ids: CLINIC_IDS.default([]) });
const EditUser = z.object({ name: z.string().trim().min(2).max(120).optional(), role: ROLE.optional(), active: z.boolean().optional(), password: z.string().optional(), clinic_ids: CLINIC_IDS.optional() });

/** Vendas e recepção trabalham numa unidade: precisam de pelo menos uma; e só unidades da própria organização. */
async function checkClinics(db: Db, org: string, role: string, ids: string[]) {
  if ((role === 'vendedor' || role === 'recepcao') && !ids.length) throw badRequest('Escolha a unidade em que essa pessoa trabalha');
  if (!ids.length) return;
  const n = Number((await db.query<{ n: string }>(`SELECT count(*) n FROM clinic WHERE organization_id = $1 AND id = ANY($2)`, [org, ids]))[0].n);
  if (n !== new Set(ids).size) throw badRequest('Unidade inválida');
}

@Controller('staff/users')
@UseGuards(StaffGuard)
@Requires('equipe')
export class StaffUsersController {
  constructor(private readonly db: Db) {}

  private list(org: string, id?: string) {
    return this.db.query(
      `SELECT id, name, email, role, active, clinic_ids, last_login_at, created_at FROM staff_user WHERE organization_id = $1 AND ($2::uuid IS NULL OR id = $2) ORDER BY active DESC, name`,
      [org, id ?? null],
    );
  }

  @Get()
  async all(@Staff() u: StaffUser) {
    return { data: await this.list(u.organization_id) };
  }

  @Post()
  async create(@Staff() u: StaffUser, @Body() body: unknown) {
    const b = parse(NewUser, body);
    if (!validPassword(b.password)) throw badRequest(PASSWORD_RULE);
    await checkClinics(this.db, u.organization_id, b.role, b.clinic_ids);
    try {
      const r = (
        await this.db.query<{ id: string }>(
          `INSERT INTO staff_user (organization_id, name, email, role, password_hash, clinic_ids) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [u.organization_id, b.name, b.email.toLowerCase(), b.role, await hashPassword(b.password), b.clinic_ids],
        )
      )[0];
      await audit(this.db, u, 'create_staff', 'staff_user', r.id, null, { name: b.name, email: b.email, role: b.role, clinic_ids: b.clinic_ids });
      return (await this.list(u.organization_id, r.id))[0];
    } catch (e: any) {
      if (e?.code === '23505') throw conflict('Já existe alguém com esse e-mail');
      throw e;
    }
  }

  @Patch(':id')
  async edit(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(EditUser, body);
    const before = (await this.list(u.organization_id, id))[0] as { role: string; active: boolean; clinic_ids: string[] } | undefined;
    if (!before) throw notFound('Pessoa não encontrada');
    await checkClinics(this.db, u.organization_id, b.role ?? before.role, b.clinic_ids ?? before.clinic_ids);
    if (b.password !== undefined && !validPassword(b.password)) throw badRequest(PASSWORD_RULE);
    const losesAdmin = before.role === 'admin' && before.active && ((b.role && b.role !== 'admin') || b.active === false);
    if (losesAdmin) {
      const n = Number((await this.db.query<{ n: string }>(`SELECT count(*) n FROM staff_user WHERE organization_id = $1 AND role = 'admin' AND active`, [u.organization_id]))[0].n);
      if (n <= 1) throw conflict('Precisa existir pelo menos um administrador ativo');
    }
    await this.db.query(
      `UPDATE staff_user SET name = COALESCE($2, name), role = COALESCE($3, role), active = COALESCE($4, active),
              password_hash = COALESCE($5, password_hash), failed_logins = CASE WHEN $5 IS NULL THEN failed_logins ELSE 0 END,
              locked_until = CASE WHEN $5 IS NULL THEN locked_until END, clinic_ids = COALESCE($6, clinic_ids), updated_at = now() WHERE id = $1`,
      [id, b.name ?? null, b.role ?? null, b.active ?? null, b.password ? await hashPassword(b.password) : null, b.clinic_ids ?? null],
    );
    const { password, ...safe } = b;
    await audit(this.db, u, 'edit_staff', 'staff_user', id, before, { ...safe, password_reset: password !== undefined });
    return (await this.list(u.organization_id, id))[0];
  }
}

@Module({
  imports: [AvailabilityModule, BookingModule],
  controllers: [StaffAuthController, StaffCatalogController, StaffAgendaController, StaffUsersController, StaffRetentionController, StaffUnitsController],
  exports: [],
  providers: [StaffGuard],
})
export class StaffModule {}
