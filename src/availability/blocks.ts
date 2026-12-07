/**
 * Motor de horários por bloco de chegada (função pura, sem banco).
 *
 * A unidade abre em períodos (manhã, tarde, noite) por dia da semana. Cada período é
 * fatiado em blocos (ex.: 15 min). Um bloco fica disponível para um procedimento se:
 *   - não está num fechamento (feriado, reforma);
 *   - respeita a antecedência mínima e o alcance da agenda;
 *   - ainda tem vaga na unidade (todas as reservas do bloco) e no procedimento.
 * A reserva ocupa só o bloco de chegada; o atendimento é por ordem de chegada.
 */
import { DateTime } from 'luxon';

export type Period = 'manha' | 'tarde' | 'noite';
export const PERIOD_LABEL: Record<Period, string> = { manha: 'Manhã', tarde: 'Tarde', noite: 'Noite' };
export const PERIOD_ORDER: Period[] = ['manha', 'tarde', 'noite'];

export interface OpeningHours {
  weekday: number; // 0 = domingo
  period: Period;
  start: string; // HH:MM
  end: string; // HH:MM (exclusivo)
}

export interface BlocksInput {
  now: Date;
  timezone: string;
  from: string; // AAAA-MM-DD (fuso da unidade)
  to: string;
  blockMinutes: number;
  hours: OpeningHours[];
  closures: Array<{ start: number; end: number }>; // epoch ms, [start, end)
  minLeadMinutes: number;
  horizonDays: number;
  unitCapacity: number;
  /** Reservas que já ocupam cada bloco na unidade: chave = epoch ms do início do bloco. */
  unitTaken: Map<number, number>;
  /** Um por procedimento da sacola: o bloco precisa ter vaga em todos. */
  services: Array<{ capacity: number; taken: Map<number, number> }>;
}

export interface Block {
  startsAt: string; // ISO no fuso da unidade
  endsAt: string;
  period: Period;
  unitLeft: number;
  serviceLeft: number;
}

/** Todos os blocos do período, com as vagas que sobram (inclui os lotados, com left = 0). */
export function allBlocks(i: BlocksInput): Block[] {
  const out: Block[] = [];
  const earliest = i.now.getTime() + i.minLeadMinutes * 60_000;
  const today = DateTime.fromJSDate(i.now, { zone: i.timezone }).startOf('day');
  const horizon = today.plus({ days: i.horizonDays }).endOf('day').toMillis();
  let day = DateTime.fromISO(i.from, { zone: i.timezone }).startOf('day');
  const last = DateTime.fromISO(i.to, { zone: i.timezone }).startOf('day');
  if (!day.isValid || !last.isValid) return out;

  const step = i.blockMinutes * 60_000;
  for (; day <= last; day = day.plus({ days: 1 })) {
    const weekday = day.weekday % 7; // luxon: 1 = segunda … 7 = domingo
    const periods = i.hours.filter((h) => h.weekday === weekday).sort((a, b) => a.start.localeCompare(b.start));
    for (const h of periods) {
      const [sh, sm] = h.start.split(':').map(Number);
      const [eh, em] = h.end.split(':').map(Number);
      // Luxon só no início do período (fuso e horário de verão); dentro dele, aritmética simples em ms.
      const p0 = day.set({ hour: sh, minute: sm });
      const pEnd = day.set({ hour: eh, minute: em }).toMillis();
      const off = p0.offset; // minutos em relação ao UTC (ex.: -180)
      for (let ms = p0.toMillis(); ms + step <= pEnd; ms += step) {
        if (ms < earliest || ms > horizon) continue;
        if (i.closures.some((c) => ms >= c.start && ms < c.end)) continue;
        out.push({
          startsAt: isoAt(ms, off),
          endsAt: isoAt(ms + step, off),
          period: h.period,
          unitLeft: Math.max(0, i.unitCapacity - (i.unitTaken.get(ms) ?? 0)),
          serviceLeft: i.services.length ? Math.min(...i.services.map((x) => Math.max(0, x.capacity - (x.taken.get(ms) ?? 0)))) : 0,
        });
      }
    }
  }
  return out;
}

const p2 = (n: number) => String(n).padStart(2, '0');
/** Mesmo formato do luxon toISO({ suppressMilliseconds: true }): 2026-12-08T10:00:00-03:00 */
export function isoAt(ms: number, offsetMinutes: number): string {
  const d = new Date(ms + offsetMinutes * 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const a = Math.abs(offsetMinutes);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}${sign}${p2(Math.floor(a / 60))}:${p2(a % 60)}`;
}

/** Só os blocos com vaga na unidade e no procedimento. */
export function freeBlocks(i: BlocksInput): Block[] {
  return allBlocks(i).filter((b) => b.unitLeft > 0 && b.serviceLeft > 0);
}
