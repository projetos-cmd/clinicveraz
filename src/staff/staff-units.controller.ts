import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { AvailabilityRepository, OCCUPYING } from '../availability/availability.repository';
import { PERIOD_ORDER } from '../availability/blocks';
import { badRequest, notFound } from '../common/problem';
import { Db } from '../db/db.module';
import { Requires, Staff, StaffGuard, StaffUser, seesClinic } from './staff-auth';
import { DAY, audit, conflict, parse } from './staff-common';

const HM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'hora no formato HH:MM');
const Hours = z
  .array(z.object({ weekday: z.number().int().min(0).max(6), period: z.enum(['manha', 'tarde', 'noite']), start: HM, end: HM }))
  .max(21)
  .refine((h) => h.every((x) => x.end > x.start), 'fim do período deve ser depois do início')
  .refine((h) => new Set(h.map((x) => `${x.weekday}-${x.period}`)).size === h.length, 'período repetido no mesmo dia');

/** "Penha Centro" → "penha-centro" (sem acento, só letras, números e hífen). */
export const slugify = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'unidade';

/** Aceita o WhatsApp como a pessoa digitar: (11) 91962-6530, 11919626530, +55 11 91962-6530. Vazio = sem WhatsApp. */
const WHATS = z.preprocess((v) => {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const s = String(v).trim();
  const d = s.replace(/\D/g, '');
  if (s.startsWith('+')) return `+${d}`;
  if (d.length === 10 || d.length === 11) return `+55${d}`;
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) return `+${d}`;
  return `+${d}`;
}, z.string().regex(/^\+[1-9][0-9]{7,14}$/, 'WhatsApp inválido: use DDD e número, ex.: (11) 91962-6530').nullable());

const UnitInput = z.object({
  name: z.string().trim().min(2).max(80),
  slug: z
    .string()
    .trim()
    .transform((s) => slugify(s))
    .optional(),
  address: z.string().trim().max(200).nullable().optional(),
  whatsapp_e164: WHATS.optional(),
  unit_capacity_per_block: z.number().int().min(1).max(50).default(2),
  min_lead_minutes: z.number().int().min(0).max(2880).default(60),
  booking_horizon_days: z.number().int().min(1).max(180).default(30),
  rt_name: z.string().trim().max(120).nullable().optional(),
  rt_registry: z.string().trim().max(60).nullable().optional(),
  active: z.boolean().default(true),
  hours: Hours.optional(),
});

const COUNCILS = ['CRM', 'CRO', 'CRBM', 'COREN', 'CRF', 'Outro'] as const;
const ProfessionalInput = z.object({
  name: z.string().trim().min(2).max(120),
  council: z.enum(COUNCILS).nullable().optional(),
  council_number: z.string().trim().max(20).nullable().optional(),
  council_uf: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'UF com 2 letras').nullable().optional(),
  active: z.boolean().optional(),
});

const Closure = z.object({
  date: DAY,
  period: z.enum(['dia', 'manha', 'tarde', 'noite']),
  reason: z.string().trim().min(3).max(200),
});

/** Unidades (administrador) e fechamentos de agenda (gerente e administrador). */
@Controller('staff/units')
@UseGuards(StaffGuard)
export class StaffUnitsController {
  constructor(
    private readonly db: Db,
    private readonly repo: AvailabilityRepository,
  ) {}

  private async list(org: string, id?: string) {
    const units = await this.db.query<any>(
      `SELECT id, name, slug, address, whatsapp_e164, timezone, block_minutes, unit_capacity_per_block, min_lead_minutes,
              booking_horizon_days, rt_name, rt_registry, active
         FROM clinic WHERE organization_id = $1 AND archived_at IS NULL AND ($2::uuid IS NULL OR id = $2) ORDER BY name`,
      [org, id ?? null],
    );
    for (const u of units) u.hours = (await this.repo.hours(u.id)).sort((a, b) => a.weekday - b.weekday || PERIOD_ORDER.indexOf(a.period) - PERIOD_ORDER.indexOf(b.period));
    return units;
  }

  private async unitOr404(staff: StaffUser, id: string) {
    const u = (await this.list(staff.organization_id, id))[0];
    if (!u || !seesClinic(staff, u.id)) throw notFound('Unidade não encontrada');
    return u;
  }

  @Get()
  @Requires('agenda')
  async all(@Staff() u: StaffUser) {
    return { data: (await this.list(u.organization_id)).filter((x: any) => seesClinic(u, x.id)) };
  }

  private async writeHours(c: { query: (q: string, a: unknown[]) => Promise<unknown> }, clinicId: string, hours: z.infer<typeof Hours>) {
    await c.query(`DELETE FROM clinic_hours WHERE clinic_id = $1`, [clinicId]);
    for (const h of hours) {
      await c.query(`INSERT INTO clinic_hours (clinic_id, weekday, period, start_time, end_time) VALUES ($1,$2,$3,$4,$5)`, [clinicId, h.weekday, h.period, h.start, h.end]);
    }
  }

  @Post()
  @Requires('unidades')
  async create(@Staff() u: StaffUser, @Body() body: unknown) {
    const b = parse(UnitInput, body);
    // Endereço curto: o digitado ou o nome; se já existir, ganha -2, -3...
    const want = b.slug || slugify(b.name);
    const taken = new Set((await this.db.query<{ slug: string }>(`SELECT slug FROM clinic WHERE slug = $1 OR slug LIKE $1 || '-%'`, [want])).map((x) => x.slug));
    let slug = want;
    for (let n = 2; taken.has(slug); n++) slug = `${want}-${n}`;
    // A nova unidade herda a política de cancelamento e as regras de pagamento da primeira.
    const base = (await this.db.query<any>(`SELECT * FROM clinic WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [u.organization_id]))[0];
    try {
      const id = await this.db.tx(async (c) => {
        const r = (
          await c.query<{ id: string }>(
            `INSERT INTO clinic (organization_id, name, slug, address, whatsapp_e164, timezone, deposit_pct, hold_ttl_minutes, refund_on_cancel,
                                 cancel_policy_text, cancel_policy_version, unit_capacity_per_block, min_lead_minutes, booking_horizon_days,
                                 rt_name, rt_registry, active)
             VALUES ($1,$2,$3,$4,$5,'America/Sao_Paulo',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
            [
              u.organization_id, b.name, slug, b.address ?? null, b.whatsapp_e164 ?? null,
              base?.deposit_pct ?? 100, base?.hold_ttl_minutes ?? 30, base?.refund_on_cancel ?? true,
              base?.cancel_policy_text ?? null, base?.cancel_policy_version ?? 1,
              b.unit_capacity_per_block, b.min_lead_minutes, b.booking_horizon_days, b.rt_name ?? null, b.rt_registry ?? null, b.active,
            ],
          )
        ).rows[0];
        await this.writeHours(c, r.id, b.hours ?? []);
        await audit(c, u, 'create_unit', 'clinic', r.id, null, { ...b });
        return r.id;
      });
      return this.unitOr404(u, id);
    } catch (e: any) {
      if (e?.code === '23505') throw conflict('Já existe uma unidade com esse endereço curto');
      throw e;
    }
  }

  @Patch(':id')
  @Requires('unidades')
  async edit(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const before = await this.unitOr404(u, id);
    const b = parse(UnitInput, { ...before, ...(body as object) });
    try {
      await this.db.tx(async (c) => {
        await c.query(
          `UPDATE clinic SET name=$2, slug=$3, address=$4, whatsapp_e164=$5, unit_capacity_per_block=$6, min_lead_minutes=$7,
                  booking_horizon_days=$8, rt_name=$9, rt_registry=$10, active=$11, updated_at=now() WHERE id=$1`,
          [id, b.name, b.slug || before.slug, b.address ?? null, b.whatsapp_e164 ?? null, b.unit_capacity_per_block, b.min_lead_minutes, b.booking_horizon_days, b.rt_name ?? null, b.rt_registry ?? null, b.active],
        );
        if ((body as any)?.hours) await this.writeHours(c, id, b.hours!);
        await audit(c, u, 'edit_unit', 'clinic', id, before, b);
      });
    } catch (e: any) {
      if (e?.code === '23505') throw conflict('Já existe uma unidade com esse endereço curto');
      throw e;
    }
    return this.unitOr404(u, id);
  }

  /** Remover = arquivar. Só sem reservas futuras, para ninguém ficar sem atendimento. */
  @Delete(':id')
  @HttpCode(204)
  @Requires('unidades')
  async remove(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string) {
    const before = await this.unitOr404(u, id);
    const future = Number(
      (await this.db.query<{ n: string }>(`SELECT count(*) AS n FROM appointment a WHERE a.clinic_id = $1 AND a.starts_at > now() AND ${OCCUPYING}`, [id]))[0].n,
    );
    if (future > 0) throw conflict(`A unidade tem ${future} reserva(s) futura(s). Remarque ou cancele antes de remover.`);
    const others = Number((await this.db.query<{ n: string }>(`SELECT count(*) AS n FROM clinic WHERE organization_id = $1 AND archived_at IS NULL AND id <> $2`, [u.organization_id, id]))[0].n);
    if (others === 0) throw conflict('Precisa existir pelo menos uma unidade');
    await this.db.query(`UPDATE clinic SET archived_at = now(), active = false, updated_at = now() WHERE id = $1`, [id]);
    await audit(this.db, u, 'archive_unit', 'clinic', id, before, null);
  }

  // ------------------------------------------------------------ fechamentos
  @Get(':id/closures')
  @Requires('agenda')
  async closures(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: Record<string, string>) {
    const unit = await this.unitOr404(u, id);
    const p = parse(z.object({ from: DAY, to: DAY }), q);
    const lo = DateTime.fromISO(p.from, { zone: unit.timezone }).startOf('day').toJSDate();
    const hi = DateTime.fromISO(p.to, { zone: unit.timezone }).plus({ days: 1 }).startOf('day').toJSDate();
    if (hi <= lo) throw badRequest('A data final precisa ser igual ou depois da inicial');
    return {
      data: await this.db.query(
        `SELECT cc.id, lower(cc.during) AS starts_at, upper(cc.during) AS ends_at, cc.reason, su.name AS by, cc.created_at
           FROM clinic_closure cc LEFT JOIN staff_user su ON su.id = cc.created_by
          WHERE cc.clinic_id = $1 AND cc.during && tstzrange($2, $3) ORDER BY lower(cc.during)`,
        [id, lo, hi],
      ),
    };
  }

  /**
   * Fecha um dia inteiro ou um período: o site para de vender esses horários na hora.
   * Reservas já feitas no trecho não são canceladas: a resposta lista quem precisa ser
   * avisada, e a recepção remarca pelo fluxo de retenção.
   */
  @Post(':id/closures')
  @Requires('fechamentos')
  async close(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const unit = await this.unitOr404(u, id);
    const b = parse(Closure, body);
    const day = DateTime.fromISO(b.date, { zone: unit.timezone }).startOf('day');
    if (!day.isValid) throw badRequest('Data inválida');
    let lo = day;
    let hi = day.plus({ days: 1 });
    if (b.period !== 'dia') {
      const h = (unit.hours as Array<{ weekday: number; period: string; start: string; end: string }>).find((x) => x.weekday === day.weekday % 7 && x.period === b.period);
      if (!h) throw badRequest('A unidade não abre nesse período nesse dia');
      const [sh, sm] = h.start.split(':').map(Number);
      const [eh, em] = h.end.split(':').map(Number);
      lo = day.set({ hour: sh, minute: sm });
      hi = day.set({ hour: eh, minute: em });
    }
    const closure = (
      await this.db.query<{ id: string }>(`INSERT INTO clinic_closure (clinic_id, during, reason, created_by) VALUES ($1, tstzrange($2, $3), $4, $5) RETURNING id`, [
        id,
        lo.toJSDate(),
        hi.toJSDate(),
        b.reason,
        u.id,
      ])
    )[0];
    await audit(this.db, u, 'close_period', 'clinic', id, null, { ...b, closure_id: closure.id });
    const affected = await this.db.query(
      `SELECT a.id, a.starts_at, a.status, cu.name AS customer_name, cu.phone_e164 AS customer_phone
         FROM appointment a JOIN customer cu ON cu.id = a.customer_id
        WHERE a.clinic_id = $1 AND a.starts_at >= $2 AND a.starts_at < $3 AND a.status IN ('hold', 'confirmed') ORDER BY a.starts_at`,
      [id, lo.toJSDate(), hi.toJSDate()],
    );
    return { id: closure.id, starts_at: lo.toISO(), ends_at: hi.toISO(), affected };
  }

  @Delete(':id/closures/:closureId')
  @HttpCode(204)
  @Requires('fechamentos')
  async reopen(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Param('closureId', ParseUUIDPipe) closureId: string) {
    await this.unitOr404(u, id);
    const r = await this.db.query(`DELETE FROM clinic_closure WHERE id = $1 AND clinic_id = $2 RETURNING id`, [closureId, id]);
    if (!r.length) throw notFound('Fechamento não encontrado');
    await audit(this.db, u, 'reopen_period', 'clinic', id, { closure_id: closureId }, null);
  }

  /** Substitui o horário de funcionamento (administrador). */
  @Put(':id/hours')
  @Requires('unidades')
  async hours(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const before = await this.unitOr404(u, id);
    const h = parse(Hours, body);
    await this.db.tx(async (c) => this.writeHours(c, id, h));
    await audit(this.db, u, 'edit_hours', 'clinic', id, before.hours, h);
    return this.unitOr404(u, id);
  }

  // ------------------------------------------------------------ profissionais da unidade
  // Só para registrar quem aplicou ao concluir. A cliente não escolhe profissional.
  private professionals(unitId: string, id?: string) {
    return this.db.query(
      `SELECT p.id, p.name, p.council, p.council_number, p.council_uf, p.active,
              (SELECT count(*)::int FROM appointment a WHERE a.professional_id = p.id) AS atendimentos
         FROM professional p JOIN clinic_professional cp ON cp.professional_id = p.id AND cp.clinic_id = $1
        WHERE ($2::uuid IS NULL OR p.id = $2) ORDER BY p.active DESC, p.name`,
      [unitId, id ?? null],
    );
  }

  @Get(':id/professionals')
  @Requires('agenda')
  async listProfessionals(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.unitOr404(u, id);
    return { data: await this.professionals(id) };
  }

  @Post(':id/professionals')
  @Requires('profissionais')
  async addProfessional(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    await this.unitOr404(u, id);
    const b = parse(ProfessionalInput, body);
    const pid = await this.db.tx(async (c) => {
      const p = (
        await c.query<{ id: string }>(
          `INSERT INTO professional (organization_id, name, council, council_number, council_uf) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [u.organization_id, b.name, b.council ?? null, b.council_number || null, b.council_uf || null],
        )
      ).rows[0];
      await c.query(`INSERT INTO clinic_professional (clinic_id, professional_id) VALUES ($1, $2)`, [id, p.id]);
      await audit(c, u, 'create_professional', 'professional', p.id, null, b);
      return p.id;
    });
    return (await this.professionals(id, pid))[0];
  }

  /** Editar ou desativar (não apaga: o histórico de atendimentos aponta para ela). */
  @Patch(':id/professionals/:pid')
  @Requires('profissionais')
  async editProfessional(@Staff() u: StaffUser, @Param('id', ParseUUIDPipe) id: string, @Param('pid', ParseUUIDPipe) pid: string, @Body() body: unknown) {
    await this.unitOr404(u, id);
    const before = (await this.professionals(id, pid))[0] as any;
    if (!before) throw notFound('Profissional não encontrada nesta unidade');
    const b = parse(ProfessionalInput, { ...before, ...(body as object) });
    await this.db.query(
      `UPDATE professional SET name=$2, council=$3, council_number=$4, council_uf=$5, active=$6, updated_at=now() WHERE id=$1`,
      [pid, b.name, b.council ?? null, b.council_number || null, b.council_uf || null, b.active ?? true],
    );
    await audit(this.db, u, 'edit_professional', 'professional', pid, before, b);
    return (await this.professionals(id, pid))[0];
  }
}
