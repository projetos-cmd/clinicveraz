import { Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import { Db } from '../db/db.module';
import { Interval, ProfessionalInput, ResourceInput, ResourceType, ServiceRules, Template } from './engine';

export interface ClinicRow {
  id: string;
  name: string;
  timezone: string;
  deposit_pct: number;
  hold_ttl_minutes: number;
  refund_on_cancel: boolean;
  cancel_window_hours: number | null;
  whatsapp_e164: string | null;
  cancel_policy_text: string | null;
  cancel_policy_version: number;
}

export interface ServiceRow {
  id: string;
  name: string;
  category: string;
  duration_min: number;
  buffer_before_min: number;
  buffer_after_min: number;
  price_cents: number;
  requires_anamnesis: boolean;
  requires_evaluation: boolean;
}

export interface AvailabilityData {
  rules: ServiceRules;
  professionals: ProfessionalInput[];
  resources: ResourceInput[];
}

const toInterval = (r: { lo: Date; hi: Date }): Interval => ({ start: r.lo.getTime(), end: r.hi.getTime() });

@Injectable()
export class AvailabilityRepository {
  constructor(private readonly db: Db) {}

  async clinic(clinicId: string): Promise<ClinicRow | null> {
    const rows = await this.db.query<ClinicRow>(
      `SELECT id, name, timezone, deposit_pct, hold_ttl_minutes, refund_on_cancel, cancel_window_hours,
              whatsapp_e164, cancel_policy_text, cancel_policy_version
         FROM clinic WHERE id = $1`,
      [clinicId],
    );
    return rows[0] ?? null;
  }

  async onlineServices(clinicId: string): Promise<ServiceRow[]> {
    return this.db.query<ServiceRow>(
      `SELECT id, name, category, duration_min, buffer_before_min, buffer_after_min, price_cents, requires_anamnesis, requires_evaluation
         FROM service WHERE clinic_id = $1 AND bookable_online AND archived_at IS NULL ORDER BY name`,
      [clinicId],
    );
  }

  /** Para a equipe: vale também procedimento que não aparece no site. */
  async serviceForStaff(clinicId: string, serviceId: string): Promise<ServiceRow | null> {
    const rows = await this.db.query<ServiceRow>(
      `SELECT id, name, category, duration_min, buffer_before_min, buffer_after_min, price_cents, requires_anamnesis, requires_evaluation
         FROM service WHERE clinic_id = $1 AND id = $2 AND archived_at IS NULL`,
      [clinicId, serviceId],
    );
    return rows[0] ?? null;
  }

  async service(clinicId: string, serviceId: string): Promise<ServiceRow | null> {
    const rows = await this.db.query<ServiceRow>(
      `SELECT id, name, category, duration_min, buffer_before_min, buffer_after_min, price_cents, requires_anamnesis, requires_evaluation
         FROM service WHERE clinic_id = $1 AND id = $2 AND bookable_online AND archived_at IS NULL`,
      [clinicId, serviceId],
    );
    return rows[0] ?? null;
  }

  /**
   * Carrega tudo que o motor precisa para [fromLocal, toLocal] no fuso da clínica.
   * Ocupações: appointment_slot ativos + schedule_exception, com 1 dia de folga
   * nas pontas para cobrir buffers.
   */
  async load(clinic: ClinicRow, service: ServiceRow, fromLocal: string, toLocal: string, professionalId?: string, ignoreAppointmentId?: string): Promise<AvailabilityData> {
    const lo = DateTime.fromISO(fromLocal, { zone: clinic.timezone }).startOf('day').minus({ days: 1 }).toJSDate();
    const hi = DateTime.fromISO(toLocal, { zone: clinic.timezone }).startOf('day').plus({ days: 2 }).toJSDate();

    const pros = await this.db.query<{ id: string; name: string }>(
      `SELECT p.id, p.name
         FROM service_professional sp
         JOIN professional p ON p.id = sp.professional_id AND p.active
         JOIN clinic_professional cp ON cp.professional_id = p.id AND cp.clinic_id = $1
        WHERE sp.service_id = $2 AND ($3::uuid IS NULL OR p.id = $3)`,
      [clinic.id, service.id, professionalId ?? null],
    );
    const proIds = pros.map((p) => p.id);

    const reqs = await this.db.query<{ resource_type: ResourceType; quantity: number }>(
      `SELECT resource_type, quantity FROM service_resource_requirement WHERE service_id = $1`,
      [service.id],
    );
    const types = reqs.map((r) => r.resource_type);

    const resources = types.length
      ? await this.db.query<{ id: string; type: ResourceType }>(
          `SELECT id, type FROM resource WHERE clinic_id = $1 AND active AND type = ANY($2::resource_type[])`,
          [clinic.id, types],
        )
      : [];
    const allIds = [...proIds, ...resources.map((r) => r.id)];

    const templates = proIds.length
      ? await this.db.query<{ resource_id: string; weekday: number; start_time: string; end_time: string; valid_from: string | null; valid_until: string | null }>(
          `SELECT resource_id, weekday, to_char(start_time,'HH24:MI') AS start_time, to_char(end_time,'HH24:MI') AS end_time,
                  to_char(valid_from,'YYYY-MM-DD') AS valid_from, to_char(valid_until,'YYYY-MM-DD') AS valid_until
             FROM schedule_template
            WHERE clinic_id = $1 AND resource_type = 'professional' AND resource_id = ANY($2::uuid[])`,
          [clinic.id, proIds],
        )
      : [];

    const busy = allIds.length
      ? await this.db.query<{ resource_id: string; lo: Date; hi: Date }>(
          `SELECT resource_id, lower(during) AS lo, upper(during) AS hi
             FROM appointment_slot
            WHERE active AND resource_id = ANY($1::uuid[]) AND during && tstzrange($2, $3)
              AND ($5::uuid IS NULL OR appointment_id <> $5)
           UNION ALL
           SELECT resource_id, lower(during), upper(during)
             FROM schedule_exception
            WHERE clinic_id = $4 AND resource_id = ANY($1::uuid[]) AND during && tstzrange($2, $3)`,
          [allIds, lo, hi, clinic.id, ignoreAppointmentId ?? null],
        )
      : [];

    const busyBy = new Map<string, Interval[]>();
    for (const b of busy) busyBy.set(b.resource_id, [...(busyBy.get(b.resource_id) ?? []), toInterval(b)]);

    const tplBy = new Map<string, Template[]>();
    for (const t of templates) {
      const tpl: Template = {
        weekday: t.weekday,
        start: t.start_time,
        end: t.end_time,
        validFrom: t.valid_from ?? undefined,
        validUntil: t.valid_until ?? undefined,
      };
      tplBy.set(t.resource_id, [...(tplBy.get(t.resource_id) ?? []), tpl]);
    }

    return {
      rules: {
        durationMin: service.duration_min,
        bufferBeforeMin: service.buffer_before_min,
        bufferAfterMin: service.buffer_after_min,
        requirements: reqs.map((r) => ({ type: r.resource_type, quantity: r.quantity })),
      },
      professionals: pros.map((p) => ({ id: p.id, name: p.name, templates: tplBy.get(p.id) ?? [], busy: busyBy.get(p.id) ?? [] })),
      resources: resources.map((r) => ({ id: r.id, type: r.type, busy: busyBy.get(r.id) ?? [] })),
    };
  }
}
