import { Controller, Get, Injectable, Module, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { badRequest, notFound } from '../common/problem';
import { AvailabilityRepository, ClinicRow, ServiceRow } from './availability.repository';
import { AvailableSlot, computeAvailability } from './engine';

const MAX_RANGE_DAYS = 31;
// Formato UUID sem exigir versão (ids de seed/legado também passam).
const uuid = () => z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'UUID inválido');

const AvailabilityQuery = z
  .object({
    service_id: uuid(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    professional_id: uuid().optional(),
  })
  .refine((q) => q.from <= q.to, { message: '`from` deve ser <= `to`' })
  .refine((q) => DateTime.fromISO(q.to).diff(DateTime.fromISO(q.from), 'days').days <= MAX_RANGE_DAYS, {
    message: `Intervalo máximo de ${MAX_RANGE_DAYS} dias`,
  });

export const depositCents = (price: number, pct: number) => Math.round((price * pct) / 100);

@Injectable()
export class AvailabilityService {
  constructor(private readonly repo: AvailabilityRepository) {}

  async clinicOr404(id: string): Promise<ClinicRow> {
    const c = await this.repo.clinic(id);
    if (!c) throw notFound('Clínica não encontrada');
    return c;
  }

  async slots(
    clinic: ClinicRow,
    service: ServiceRow,
    from: string,
    to: string,
    professionalId?: string,
    now = new Date(),
    minLeadMin?: number,
    ignoreAppointmentId?: string,
  ): Promise<AvailableSlot[]> {
    const data = await this.repo.load(clinic, service, from, to, professionalId, ignoreAppointmentId);
    return computeAvailability({
      now,
      timezone: clinic.timezone,
      from,
      to,
      service: data.rules,
      professionals: data.professionals,
      resources: data.resources,
      minLeadMin: minLeadMin ?? Number(process.env.MIN_LEAD_MINUTES ?? 120),
    });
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
    const c = await this.svc.clinicOr404(clinicId);
    return {
      id: c.id,
      name: c.name,
      timezone: c.timezone,
      policy: {
        deposit_pct: c.deposit_pct,
        hold_ttl_minutes: c.hold_ttl_minutes,
        refund_on_cancel: c.refund_on_cancel,
        cancel_window_hours: c.cancel_window_hours,
      },
      contact: { whatsapp_e164: c.whatsapp_e164 },
      cancel_policy: { version: c.cancel_policy_version, text: c.cancel_policy_text, channel: 'whatsapp' },
    };
  }

  @Get('services')
  async listServices(@Param('clinicId', ParseUUIDPipe) clinicId: string) {
    const c = await this.svc.clinicOr404(clinicId);
    const rows = await this.repo.onlineServices(clinicId);
    return {
      data: rows.map((s) => ({
        id: s.id,
        name: s.name,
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
    const service = await this.repo.service(clinicId, q.service_id);
    if (!service) throw notFound('Serviço não encontrado ou não reservável online');

    const slots = await this.svc.slots(clinic, service, q.from, q.to, q.professional_id);
    return {
      service_id: service.id,
      timezone: clinic.timezone,
      slots: slots.map((s) => ({
        starts_at: s.startsAt,
        ends_at: s.endsAt,
        professional_id: s.professionalId,
        professional_name: s.professionalName,
      })),
    };
  }
}

@Module({
  controllers: [ClinicController],
  providers: [AvailabilityRepository, AvailabilityService],
  exports: [AvailabilityRepository, AvailabilityService],
})
export class AvailabilityModule {}
