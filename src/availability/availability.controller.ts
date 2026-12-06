import { Controller, Get, HttpStatus, Injectable, Module, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { DateTime } from 'luxon';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { ProblemException, badRequest, notFound } from '../common/problem';
import { AvailabilityRepository, ClinicRow, ServiceRow } from './availability.repository';
import { Block, PERIOD_LABEL, freeBlocks } from './blocks';

const MAX_RANGE_DAYS = 45;
const uuid = () => z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'UUID inválido');

const AvailabilityQuery = z
  .object({
    service_id: uuid(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .refine((q) => q.from <= q.to, { message: '`from` deve ser <= `to`' })
  .refine((q) => DateTime.fromISO(q.to).diff(DateTime.fromISO(q.from), 'days').days <= MAX_RANGE_DAYS, {
    message: `Intervalo máximo de ${MAX_RANGE_DAYS} dias`,
  });

export const depositCents = (price: number, pct: number) => Math.round((price * pct) / 100);

export interface BlockOptions {
  now?: Date;
  /** Equipe: sem antecedência mínima e com alcance maior. */
  staff?: boolean;
  ignoreAppointmentId?: string;
}

@Injectable()
export class AvailabilityService {
  constructor(private readonly repo: AvailabilityRepository) {}

  async clinicOr404(id: string): Promise<ClinicRow> {
    const c = await this.repo.clinic(id);
    if (!c) throw notFound('Unidade não encontrada');
    return c;
  }

  /** Blocos com vaga para o procedimento entre `from` e `to` (dias no fuso da unidade). */
  async blocks(clinic: ClinicRow, service: ServiceRow, from: string, to: string, o: BlockOptions = {}): Promise<Block[]> {
    const now = o.now ?? new Date();
    const lo = DateTime.fromISO(from, { zone: clinic.timezone }).startOf('day').toJSDate();
    const hi = DateTime.fromISO(to, { zone: clinic.timezone }).plus({ days: 1 }).startOf('day').toJSDate();
    const [hours, closures, taken] = await Promise.all([
      this.repo.hours(clinic.id),
      this.repo.closures(clinic.id, lo, hi),
      this.repo.taken(clinic.id, service.id, lo, hi, o.ignoreAppointmentId),
    ]);
    const envLead = process.env.MIN_LEAD_MINUTES;
    return freeBlocks({
      now,
      timezone: clinic.timezone,
      from,
      to,
      blockMinutes: clinic.block_minutes,
      hours,
      closures,
      minLeadMinutes: o.staff ? 0 : envLead !== undefined ? Number(envLead) : clinic.min_lead_minutes,
      horizonDays: o.staff ? 180 : clinic.booking_horizon_days,
      unitCapacity: clinic.unit_capacity_per_block,
      serviceCapacity: service.capacity_per_block,
      unitTaken: taken.unit,
      serviceTaken: taken.service,
    });
  }

  /** O horário pedido é um bloco válido (funcionamento, fechamento, antecedência) com vaga agora? */
  async validBlock(clinic: ClinicRow, service: ServiceRow, startsAt: Date, o: BlockOptions = {}): Promise<Block | null> {
    const day = DateTime.fromJSDate(startsAt, { zone: clinic.timezone }).toISODate()!;
    return (await this.blocks(clinic, service, day, day, o)).find((b) => Date.parse(b.startsAt) === startsAt.getTime()) ?? null;
  }

  /**
   * Trava de capacidade dentro da transação da reserva: serializa reservas da unidade
   * (lock na linha da unidade) e reconta as vagas do bloco. Lança 409 se lotou.
   */
  async lockAndCheckCapacity(c: PoolClient, clinic: ClinicRow, service: ServiceRow, startsAt: Date, ignoreAppointmentId?: string) {
    await c.query(`SELECT id FROM clinic WHERE id = $1 FOR UPDATE`, [clinic.id]);
    const t = await this.repo.taken(clinic.id, service.id, startsAt, new Date(startsAt.getTime() + 1), ignoreAppointmentId, c);
    const k = startsAt.getTime();
    if ((t.unit.get(k) ?? 0) >= clinic.unit_capacity_per_block || (t.service.get(k) ?? 0) >= service.capacity_per_block) {
      throw new ProblemException(HttpStatus.CONFLICT, 'slot_taken', 'As vagas desse horário acabaram de ser preenchidas. Escolha outro.');
    }
  }

  /** Próximos blocos livres a partir de um horário (sugestões quando lota). */
  async suggestions(clinic: ClinicRow, service: ServiceRow, after: Date, n = 3, o: BlockOptions = {}) {
    const from = DateTime.fromJSDate(after, { zone: clinic.timezone }).toISODate()!;
    const to = DateTime.fromJSDate(after, { zone: clinic.timezone }).plus({ days: 7 }).toISODate()!;
    return (await this.blocks(clinic, service, from, to, o)).filter((b) => Date.parse(b.startsAt) > after.getTime()).slice(0, n);
  }
}

export const blockView = (b: Block) => ({ starts_at: b.startsAt, ends_at: b.endsAt, period: b.period, period_label: PERIOD_LABEL[b.period] });

export const clinicView = (c: ClinicRow) => ({
  id: c.id,
  slug: c.slug,
  name: c.name,
  address: c.address,
  timezone: c.timezone,
  policy: {
    deposit_pct: c.deposit_pct,
    hold_ttl_minutes: c.hold_ttl_minutes,
    refund_on_cancel: c.refund_on_cancel,
    cancel_window_hours: c.cancel_window_hours,
    block_minutes: c.block_minutes,
    min_lead_minutes: c.min_lead_minutes,
    booking_horizon_days: c.booking_horizon_days,
    arrival_note: 'Selecione seu horário de preferência. Atendemos por ordem de chegada dentro desse horário. Chegue com 10 minutos de antecedência.',
  },
  contact: { whatsapp_e164: c.whatsapp_e164 },
  cancel_policy: { version: c.cancel_policy_version, text: c.cancel_policy_text, channel: 'whatsapp' },
  technical_lead: c.rt_name ? { name: c.rt_name, registry: c.rt_registry } : null,
});

@Controller('units')
export class UnitController {
  constructor(private readonly repo: AvailabilityRepository) {}

  /** Unidades abertas para agendamento (o site pergunta só quando houver mais de uma). */
  @Get()
  async list() {
    return { data: (await this.repo.activeClinics()).map((c) => ({ id: c.id, slug: c.slug, name: c.name, address: c.address })) };
  }

  @Get(':slug')
  async bySlug(@Param('slug') slug: string) {
    const c = /^[0-9a-f-]{36}$/i.test(slug) ? await this.repo.clinic(slug) : await this.repo.clinicBySlug(slug.toLowerCase());
    if (!c || !c.active) throw notFound('Unidade não encontrada');
    return clinicView(c);
  }
}

@Controller('clinics/:clinicId')
export class ClinicController {
  constructor(
    private readonly svc: AvailabilityService,
    private readonly repo: AvailabilityRepository,
  ) {}

  @Get()
  async getClinic(@Param('clinicId', ParseUUIDPipe) clinicId: string) {
    return clinicView(await this.svc.clinicOr404(clinicId));
  }

  @Get('services')
  async listServices(@Param('clinicId', ParseUUIDPipe) clinicId: string) {
    const c = await this.svc.clinicOr404(clinicId);
    const rows = await this.repo.onlineServices(clinicId);
    return {
      data: rows.map((s) => ({
        id: s.id,
        name: s.name,
        category: s.category,
        duration_min: s.duration_min,
        price_cents: s.price_cents,
        deposit_cents: depositCents(s.price_cents, c.deposit_pct),
        requires_anamnesis: s.requires_anamnesis,
        requires_evaluation: s.requires_evaluation,
      })),
    };
  }

  @Get('availability')
  async availability(@Param('clinicId', ParseUUIDPipe) clinicId: string, @Query() raw: Record<string, string>) {
    const parsed = AvailabilityQuery.safeParse(raw);
    if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; '));
    const q = parsed.data;
    const clinic = await this.svc.clinicOr404(clinicId);
    if (!clinic.active) throw notFound('Unidade não encontrada');
    const service = await this.repo.service(clinicId, q.service_id);
    if (!service) throw notFound('Procedimento não encontrado ou não reservável online');
    const blocks = await this.svc.blocks(clinic, service, q.from, q.to);
    return { service_id: service.id, timezone: clinic.timezone, block_minutes: clinic.block_minutes, slots: blocks.map(blockView) };
  }
}

@Module({
  controllers: [UnitController, ClinicController],
  providers: [AvailabilityRepository, AvailabilityService],
  exports: [AvailabilityRepository, AvailabilityService],
})
export class AvailabilityModule {}
