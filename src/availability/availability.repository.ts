import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { Db } from '../db/db.module';
import { OpeningHours, Period } from './blocks';

export interface ClinicRow {
  id: string;
  organization_id: string;
  name: string;
  slug: string | null;
  address: string | null;
  timezone: string;
  deposit_pct: number;
  hold_ttl_minutes: number;
  refund_on_cancel: boolean;
  cancel_window_hours: number | null;
  whatsapp_e164: string | null;
  cancel_policy_text: string | null;
  cancel_policy_version: number;
  block_minutes: number;
  unit_capacity_per_block: number;
  min_lead_minutes: number;
  booking_horizon_days: number;
  rt_name: string | null;
  rt_registry: string | null;
  active: boolean;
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
  capacity_per_block: number;
}

/** Status que ocupam vaga no bloco (reserva provisória só enquanto não expira). */
export const OCCUPYING = `(a.status IN ('confirmed', 'in_service', 'completed', 'no_show') OR (a.status = 'hold' AND a.hold_expires_at > now()))`;

const CLINIC_COLS = `id, organization_id, name, slug, address, timezone, deposit_pct, hold_ttl_minutes, refund_on_cancel, cancel_window_hours,
  whatsapp_e164, cancel_policy_text, cancel_policy_version, block_minutes, unit_capacity_per_block, min_lead_minutes,
  booking_horizon_days, rt_name, rt_registry, active`;
const SERVICE_COLS = `id, name, category, duration_min, buffer_before_min, buffer_after_min, price_cents, requires_anamnesis, requires_evaluation, capacity_per_block`;

@Injectable()
export class AvailabilityRepository {
  constructor(private readonly db: Db) {}

  async clinic(clinicId: string): Promise<ClinicRow | null> {
    return (await this.db.query<ClinicRow>(`SELECT ${CLINIC_COLS} FROM clinic WHERE id = $1 AND archived_at IS NULL`, [clinicId]))[0] ?? null;
  }

  async clinicBySlug(slug: string): Promise<ClinicRow | null> {
    return (await this.db.query<ClinicRow>(`SELECT ${CLINIC_COLS} FROM clinic WHERE slug = $1 AND archived_at IS NULL ORDER BY created_at LIMIT 1`, [slug]))[0] ?? null;
  }

  async activeClinics(): Promise<ClinicRow[]> {
    return this.db.query<ClinicRow>(`SELECT ${CLINIC_COLS} FROM clinic WHERE active AND archived_at IS NULL ORDER BY name`);
  }

  async onlineServices(clinicId: string): Promise<ServiceRow[]> {
    return this.db.query<ServiceRow>(`SELECT ${SERVICE_COLS} FROM service WHERE clinic_id = $1 AND bookable_online AND archived_at IS NULL ORDER BY name`, [clinicId]);
  }

  /** Para a equipe: vale também procedimento que não aparece no site. */
  async serviceForStaff(clinicId: string, serviceId: string): Promise<ServiceRow | null> {
    return (await this.db.query<ServiceRow>(`SELECT ${SERVICE_COLS} FROM service WHERE clinic_id = $1 AND id = $2 AND archived_at IS NULL`, [clinicId, serviceId]))[0] ?? null;
  }

  async service(clinicId: string, serviceId: string): Promise<ServiceRow | null> {
    return (
      (await this.db.query<ServiceRow>(`SELECT ${SERVICE_COLS} FROM service WHERE clinic_id = $1 AND id = $2 AND bookable_online AND archived_at IS NULL`, [clinicId, serviceId]))[0] ??
      null
    );
  }

  async hours(clinicId: string): Promise<OpeningHours[]> {
    const rows = await this.db.query<{ weekday: number; period: Period; start: string; end: string }>(
      `SELECT weekday, period, to_char(start_time, 'HH24:MI') AS start, to_char(end_time, 'HH24:MI') AS "end" FROM clinic_hours WHERE clinic_id = $1`,
      [clinicId],
    );
    return rows;
  }

  async closures(clinicId: string, lo: Date, hi: Date) {
    const rows = await this.db.query<{ lo: Date; hi: Date }>(
      `SELECT lower(during) AS lo, upper(during) AS hi FROM clinic_closure WHERE clinic_id = $1 AND during && tstzrange($2, $3)`,
      [clinicId, lo, hi],
    );
    return rows.map((r) => ({ start: r.lo.getTime(), end: r.hi.getTime() }));
  }

  /** Reservas que ocupam cada bloco, na unidade inteira e só do procedimento. */
  async taken(clinicId: string, serviceId: string, lo: Date, hi: Date, ignoreAppointmentId?: string, c?: PoolClient) {
    const sql = `SELECT a.starts_at, count(*)::int AS unit, count(*) FILTER (WHERE a.service_id = $2)::int AS service
                   FROM appointment a
                  WHERE a.clinic_id = $1 AND a.starts_at >= $3 AND a.starts_at < $4 AND ${OCCUPYING}
                    AND ($5::uuid IS NULL OR a.id <> $5)
                  GROUP BY a.starts_at`;
    const args = [clinicId, serviceId, lo, hi, ignoreAppointmentId ?? null];
    const rows: Array<{ starts_at: Date; unit: number; service: number }> = c ? (await c.query(sql, args)).rows : await this.db.query(sql, args);
    const unit = new Map<number, number>();
    const service = new Map<number, number>();
    for (const r of rows) {
      unit.set(r.starts_at.getTime(), r.unit);
      service.set(r.starts_at.getTime(), r.service);
    }
    return { unit, service };
  }
}
