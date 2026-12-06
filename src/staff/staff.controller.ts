import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Module, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { DateTime } from 'luxon';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AvailabilityModule, AvailabilityService } from '../availability/availability.controller';
import { AvailabilityRepository, ClinicRow } from '../availability/availability.repository';
import { blockFor } from '../availability/engine';
import { BookingModule } from '../booking/booking.controller';
import { BookingService } from '../booking/booking.service';
import { ProblemException, badRequest, notFound } from '../common/problem';
import { Db } from '../db/db.module';
import {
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

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'UUID inválido');
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data no formato AAAA-MM-DD');
const ROLE = z.enum(['admin', 'gerente', 'vendedor', 'recepcao']);
const PHONE = z.string().regex(/^\+[1-9][0-9]{7,14}$/, 'telefone no formato +5511999990000');

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw badRequest(r.error.issues.map((i) => `${i.path.join('.') || 'corpo'}: ${i.message}`).join('; '));
  return r.data;
}
const conflict = (detail: string) => new ProblemException(HttpStatus.CONFLICT, 'conflict', detail);

async function audit(c: PoolClient | Db, staff: StaffUser, action: string, entity: string, id: string, before: unknown, after: unknown) {
  const sql = `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, before, after) VALUES ('user', $1, $2, $3, $4, $5, $6)`;
  const args = [staff.id, action, entity, id, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null];
  if (c instanceof Db) await c.query(sql, args);
  else await c.query(sql, args);
}

/** Clínica da organização da pessoa (a primeira, se não vier na URL). */
async function clinicFor(db: Db, repo: AvailabilityRepository, staff: StaffUser, clinicId?: string): Promise<ClinicRow> {
  const id =
    clinicId ??
    (await db.query<{ id: string }>(`SELECT id FROM clinic WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [staff.organization_id]))[0]?.id;
  const ok = id && (await db.query(`SELECT 1 FROM clinic WHERE id = $1 AND organization_id = $2`, [id, staff.organization_id]))[0];
  if (!ok) throw notFound('Clínica não encontrada');
  return (await repo.clinic(id))!;
}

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
      `SELECT id, name, timezone FROM clinic WHERE organization_id = $1 ORDER BY created_at`,
      [u.organization_id],
    );
    return { id: u.id, name: u.name, email: u.email, role: u.role, role_label: ROLE_LABEL[u.role], permissions: permissionsOf(u.role), clinics };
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
  duration_min: z.number().int().min(5).max(600),
  buffer_before_min: z.number().int().min(0).max(120).default(0),
  buffer_after_min: z.number().int().min(0).max(120).default(0),
  price_cents: z.number().int().min(0).max(100_000_00),
  bookable_online: z.boolean().default(false),
  requires_anamnesis: z.boolean().default(true),
  needs_room: z.boolean().default(true),
  professional_ids: z.array(UUID).default([]),
});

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
              s.bookable_online, s.requires_anamnesis,
              EXISTS (SELECT 1 FROM service_resource_requirement r WHERE r.service_id = s.id AND r.resource_type = 'room') AS needs_room,
              COALESCE((SELECT array_agg(sp.professional_id ORDER BY sp.professional_id) FROM service_professional sp WHERE sp.service_id = s.id), '{}') AS professional_ids,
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

  private async writeLinks(c: PoolClient, clinicId: string, serviceId: string, b: z.infer<typeof ServiceInput>) {
    if (b.professional_ids.length) {
      const ok = await c.query(`SELECT professional_id FROM clinic_professional WHERE clinic_id = $1 AND professional_id = ANY($2::uuid[])`, [clinicId, b.professional_ids]);
      if (ok.rowCount !== new Set(b.professional_ids).size) throw badRequest('Profissional não pertence a esta clínica');
    }
    await c.query(`DELETE FROM service_professional WHERE service_id = $1`, [serviceId]);
    for (const p of new Set(b.professional_ids)) await c.query(`INSERT INTO service_professional (service_id, professional_id) VALUES ($1, $2)`, [serviceId, p]);
    await c.query(`DELETE FROM service_resource_requirement WHERE service_id = $1 AND resource_type = 'room'`, [serviceId]);
    if (b.needs_room) await c.query(`INSERT INTO service_resource_requirement (service_id, resource_type, quantity) VALUES ($1, 'room', 1)`, [serviceId]);
  }

  @Post('services')
  async create(@Staff() u: StaffUser, @Body() body: unknown, @Query('clinic_id') clinicId?: string) {
    const b = parse(ServiceInput, body);
    const clinic = await clinicFor(this.db, this.repo, u, clinicId);
    const id = await this.db.tx(async (c) => {
      const s = (
        await c.query<{ id: string }>(
          `INSERT INTO service (clinic_id, name, category, duration_min, buffer_before_min, buffer_after_min, price_cents, bookable_online, requires_anamnesis)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [clinic.id, b.name, b.category, b.duration_min, b.buffer_before_min, b.buffer_after_min, b.price_cents, b.bookable_online, b.requires_anamnesis],
        )
      ).rows[0];
      await this.writeLinks(c, clinic.id, s.id, b);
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
                bookable_online=$8, requires_anamnesis=$9, updated_at=now() WHERE id=$1`,
        [id, b.name, b.category, b.duration_min, b.buffer_before_min, b.buffer_after_min, b.price_cents, b.bookable_online, b.requires_anamnesis],
      );
      await this.writeLinks(c, clinic.id, id, b);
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
  service_id: UUID,
  professional_id: UUID,
  starts_at: z.string().min(10),
  customer: z.object({ name: z.string().trim().min(2).max(120), phone_e164: PHONE, email: z.string().email().optional().or(z.literal('').transform(() => undefined)) }),
  price_cents: z.number().int().min(0).max(100_000_00).optional(),
  notes: z.string().trim().max(500).optional(),
});
const StatusChange = z.object({ status: z.enum(['in_service', 'completed', 'no_show', 'canceled']), reason: z.string().trim().max(300).optional() });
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
    const p = parse(z.object({ service_id: UUID, from: DAY, to: DAY, professional_id: UUID.optional(), clinic_id: UUID.optional() }), q);
    const clinic = await clinicFor(this.db, this.repo, u, p.clinic_id);
    const service = await this.repo.serviceForStaff(clinic.id, p.service_id);
    if (!service) throw notFound('Procedimento não encontrado');
    if (DateTime.fromISO(p.to).diff(DateTime.fromISO(p.from), 'days').days > 31) throw badRequest('Período máximo de 31 dias');
    // A equipe pode encaixar sem a antecedência mínima do site.
    const slots = await this.availability.slots(clinic, service, p.from, p.to, p.professional_id, new Date(), 0);
    return {
      timezone: clinic.timezone,
      slots: slots.map((s) => ({ starts_at: s.startsAt, ends_at: s.endsAt, professional_id: s.professionalId, professional_name: s.professionalName })),
    };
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

    const service = await this.repo.serviceForStaff(clinic.id, b.service_id);
    if (!service) throw notFound('Procedimento não encontrado');
    const starts = new Date(b.starts_at);
    if (Number.isNaN(starts.getTime())) throw badRequest('starts_at inválido');
    const day = DateTime.fromJSDate(starts, { zone: clinic.timezone }).toISODate()!;
    const daySlots = await this.availability.slots(clinic, service, day, day, b.professional_id, new Date(), 0);
    const match = daySlots.find((s) => Date.parse(s.startsAt) === starts.getTime());
    if (!match) throw new ProblemException(HttpStatus.CONFLICT, 'slot_taken', 'Horário indisponível para esta profissional');

    const block = blockFor(starts, { durationMin: service.duration_min, bufferBeforeMin: service.buffer_before_min, bufferAfterMin: service.buffer_after_min });
    const range = `[${new Date(block.start).toISOString()},${new Date(block.end).toISOString()})`;
    const ends = new Date(starts.getTime() + service.duration_min * 60_000);
    const price = b.price_cents ?? service.price_cents;

    try {
      const id = await this.db.tx(async (c) => {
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
        const a = (
          await c.query<{ id: string }>(
            `INSERT INTO appointment (clinic_id, customer_id, service_id, professional_id, starts_at, ends_at, status, channel,
                                      price_cents, deposit_cents, idempotency_key, booked_by_staff_id, payment_at_clinic, notes)
             VALUES ($1,$2,$3,$4,$5,$6,'confirmed','reception',$7,0,$8,$9,true,$10) RETURNING id`,
            [clinic.id, cust.id, service.id, b.professional_id, starts, ends, price, key, u.id, b.notes ?? null],
          )
        ).rows[0];
        await c.query(`INSERT INTO appointment_slot (appointment_id, clinic_id, resource_type, resource_id, during) VALUES ($1,$2,'professional',$3,$4)`, [
          a.id,
          clinic.id,
          b.professional_id,
          range,
        ]);
        for (const rid of match.resourceIds) {
          await c.query(`INSERT INTO appointment_slot (appointment_id, clinic_id, resource_type, resource_id, during) SELECT $1,$2,type,id,$4 FROM resource WHERE id=$3`, [
            a.id,
            clinic.id,
            rid,
            range,
          ]);
        }
        await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,'appointment.confirmed','appointment',$2,$3)`, [
          clinic.id,
          a.id,
          JSON.stringify({ channel: 'staff', payment_at_clinic: true }),
        ]);
        await audit(c, u, 'staff_booking', 'appointment', a.id, null, { service_id: service.id, starts_at: starts.toISOString(), price_cents: price });
        return a.id;
      });
      return this.one(id);
    } catch (e: any) {
      if (e?.code === '23P01') throw new ProblemException(HttpStatus.CONFLICT, 'slot_taken', 'Esse horário acabou de ser ocupado');
      throw e;
    }
  }

  private async rows(where: string, args: unknown[]) {
    return this.db.query(
      `SELECT a.id, a.starts_at, a.ends_at, a.status, a.channel, a.price_cents, a.payment_at_clinic, a.notes, a.hold_expires_at,
              a.professional_id, pr.name AS professional_name, a.service_id, sv.name AS service_name,
              cu.name AS customer_name, cu.phone_e164 AS customer_phone, cu.email AS customer_email,
              st.name AS booked_by, a.created_at,
              (SELECT p.status FROM payment p WHERE p.appointment_id = a.id ORDER BY p.created_at DESC LIMIT 1) AS payment_status
         FROM appointment a
         JOIN professional pr ON pr.id = a.professional_id
         JOIN service sv ON sv.id = a.service_id
         JOIN customer cu ON cu.id = a.customer_id
         LEFT JOIN staff_user st ON st.id = a.booked_by_staff_id
        WHERE ${where} ORDER BY a.starts_at`,
      args,
    );
  }
  private async one(id: string) {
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
    if (hi.diff(lo, 'days').days > 42) throw badRequest('Período máximo de 6 semanas');
    const professionals = await this.db.query(
      `SELECT p.id, p.name FROM professional p JOIN clinic_professional cp ON cp.professional_id = p.id AND cp.clinic_id = $1 WHERE p.active ORDER BY p.name`,
      [clinic.id],
    );
    const hours = await this.db.query(
      `SELECT resource_id AS professional_id, weekday, to_char(start_time,'HH24:MI') AS start, to_char(end_time,'HH24:MI') AS "end"
         FROM schedule_template WHERE clinic_id = $1 AND resource_type = 'professional'
          AND valid_from <= $3::date AND (valid_until IS NULL OR valid_until >= $2::date)`,
      [clinic.id, p.from, p.to],
    );
    const data = await this.rows(`a.clinic_id = $1 AND a.starts_at >= $2 AND a.starts_at < $3 AND a.status <> 'expired'`, [clinic.id, lo.toJSDate(), hi.toJSDate()]);
    return { clinic: { id: clinic.id, name: clinic.name, timezone: clinic.timezone }, professionals, hours, data };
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
    if (!a) throw notFound('Reserva não encontrada');
    if (b.status === 'canceled') {
      const r = await this.booking.cancel(id, { staff: true }, b.reason ?? 'cancelada pela clínica');
      await audit(this.db, u, 'cancel_appointment', 'appointment', id, { status: a.status }, { status: 'canceled', refund: r.refund ? 'sim' : 'não' });
      return { appointment: await this.one(id), refund: r.refund ?? null };
    }
    if (!ALLOWED[b.status].includes(a.status)) throw new ProblemException(HttpStatus.CONFLICT, 'invalid_transition', `Não dá para ir de ${a.status} para ${b.status}`);
    await this.db.tx(async (c) => {
      await c.query(`UPDATE appointment SET status = $2, updated_at = now() WHERE id = $1`, [id, b.status]);
      if (b.status === 'no_show') await c.query(`UPDATE appointment_slot SET active = false WHERE appointment_id = $1`, [id]);
      await c.query(`INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data) VALUES ($1,$2,'appointment',$3,'{}')`, [a.clinic_id, `appointment.${b.status}`, id]);
      await audit(c, u, 'appointment_status', 'appointment', id, { status: a.status }, { status: b.status });
    });
    return { appointment: await this.one(id) };
  }
}

// ================================================================== equipe (só administrador)
const NewUser = z.object({ name: z.string().trim().min(2).max(120), email: z.string().email(), role: ROLE, password: z.string() });
const EditUser = z.object({ name: z.string().trim().min(2).max(120).optional(), role: ROLE.optional(), active: z.boolean().optional(), password: z.string().optional() });

@Controller('staff/users')
@UseGuards(StaffGuard)
@Requires('equipe')
export class StaffUsersController {
  constructor(private readonly db: Db) {}

  private list(org: string, id?: string) {
    return this.db.query(
      `SELECT id, name, email, role, active, last_login_at, created_at FROM staff_user WHERE organization_id = $1 AND ($2::uuid IS NULL OR id = $2) ORDER BY active DESC, name`,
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
    try {
      const r = (
        await this.db.query<{ id: string }>(
          `INSERT INTO staff_user (organization_id, name, email, role, password_hash) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [u.organization_id, b.name, b.email.toLowerCase(), b.role, await hashPassword(b.password)],
        )
      )[0];
      await audit(this.db, u, 'create_staff', 'staff_user', r.id, null, { name: b.name, email: b.email, role: b.role });
      return (await this.list(u.organization_id, r.id))[0];
    } catch (e: any) {
      if (e?.code === '23505') throw conflict('Já existe alguém com esse e-mail');
      throw e;
    }
  }

  @Patch(':id')
  async edit(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(EditUser, body);
    const before = (await this.list(u.organization_id, id))[0] as { role: string; active: boolean } | undefined;
    if (!before) throw notFound('Pessoa não encontrada');
    if (b.password !== undefined && !validPassword(b.password)) throw badRequest(PASSWORD_RULE);
    const losesAdmin = before.role === 'admin' && before.active && ((b.role && b.role !== 'admin') || b.active === false);
    if (losesAdmin) {
      const n = Number((await this.db.query<{ n: string }>(`SELECT count(*) n FROM staff_user WHERE organization_id = $1 AND role = 'admin' AND active`, [u.organization_id]))[0].n);
      if (n <= 1) throw conflict('Precisa existir pelo menos um administrador ativo');
    }
    await this.db.query(
      `UPDATE staff_user SET name = COALESCE($2, name), role = COALESCE($3, role), active = COALESCE($4, active),
              password_hash = COALESCE($5, password_hash), failed_logins = CASE WHEN $5 IS NULL THEN failed_logins ELSE 0 END,
              locked_until = CASE WHEN $5 IS NULL THEN locked_until END, updated_at = now() WHERE id = $1`,
      [id, b.name ?? null, b.role ?? null, b.active ?? null, b.password ? await hashPassword(b.password) : null],
    );
    const { password, ...safe } = b;
    await audit(this.db, u, 'edit_staff', 'staff_user', id, before, { ...safe, password_reset: password !== undefined });
    return (await this.list(u.organization_id, id))[0];
  }
}

@Module({
  imports: [AvailabilityModule, BookingModule],
  controllers: [StaffAuthController, StaffCatalogController, StaffAgendaController, StaffUsersController],
  providers: [StaffGuard],
})
export class StaffModule {}
