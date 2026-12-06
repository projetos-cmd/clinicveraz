/**
 * Motor de disponibilidade — função pura, sem banco, sem relógio implícito.
 *
 * Recebe a grade (no fuso da clínica), as ocupações já existentes (UTC) e as
 * regras do serviço, e devolve os horários em que o serviço cabe inteiro:
 * profissional livre + cada recurso exigido (sala, equipamento) livre.
 *
 * Regras:
 *  - O procedimento (duração) precisa caber dentro de uma janela da grade.
 *  - O bloco ocupado = [início − buffer_antes, fim + buffer_depois) e não pode
 *    sobrepor nenhuma ocupação/exceção do profissional nem dos recursos escolhidos.
 *  - Inícios em passos de `stepMin`, alinhados ao início da janela.
 *  - Nada antes de `now + minLeadMin`.
 */
import { DateTime } from 'luxon';

export type ResourceType = 'room' | 'equipment';

export interface Interval {
  start: number; // epoch ms, inclusivo
  end: number; // epoch ms, exclusivo
}

export interface Template {
  weekday: number; // 0 = domingo … 6 = sábado
  start: string; // 'HH:mm' no fuso da clínica
  end: string; // 'HH:mm'
  validFrom?: string; // 'yyyy-MM-dd'
  validUntil?: string; // 'yyyy-MM-dd' inclusivo
}

export interface ProfessionalInput {
  id: string;
  name: string;
  templates: Template[];
  busy: Interval[]; // reservas ativas + exceções (férias, bloqueios)
}

export interface ResourceInput {
  id: string;
  type: ResourceType;
  busy: Interval[];
}

export interface ServiceRules {
  durationMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  requirements: { type: ResourceType; quantity: number }[];
}

export interface EngineInput {
  now: Date;
  timezone: string;
  from: string; // 'yyyy-MM-dd' (data local da clínica)
  to: string; // 'yyyy-MM-dd' inclusivo
  service: ServiceRules;
  professionals: ProfessionalInput[];
  resources: ResourceInput[];
  stepMin?: number; // padrão 15
  minLeadMin?: number; // padrão 120
}

export interface AvailableSlot {
  startsAt: string; // ISO com offset da clínica
  endsAt: string;
  professionalId: string;
  professionalName: string;
  resourceIds: string[]; // sugestão de alocação (revalidada na criação)
}

const MIN = 60_000;

export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end;
}

function isFree(block: Interval, busy: Interval[]): boolean {
  for (const b of busy) if (overlaps(block, b)) return false;
  return true;
}

function templateAppliesOn(t: Template, day: DateTime): boolean {
  if (day.weekday % 7 !== t.weekday) return false; // luxon: 1 = seg … 7 = dom
  const iso = day.toISODate()!;
  if (t.validFrom && iso < t.validFrom) return false;
  if (t.validUntil && iso > t.validUntil) return false;
  return true;
}

function atLocal(day: DateTime, hhmm: string): DateTime {
  const [h, m] = hhmm.split(':').map(Number);
  return day.set({ hour: h, minute: m, second: 0, millisecond: 0 });
}

/** Escolhe recursos livres para todas as exigências; null se alguma não fecha. */
function pickResources(block: Interval, rules: ServiceRules, resources: ResourceInput[]): string[] | null {
  const chosen: string[] = [];
  for (const req of rules.requirements) {
    const free = resources.filter((r) => r.type === req.type && !chosen.includes(r.id) && isFree(block, r.busy));
    if (free.length < req.quantity) return null;
    chosen.push(...free.slice(0, req.quantity).map((r) => r.id));
  }
  return chosen;
}

export function computeAvailability(input: EngineInput): AvailableSlot[] {
  const step = (input.stepMin ?? 15) * MIN;
  const earliest = input.now.getTime() + (input.minLeadMin ?? 120) * MIN;
  const { durationMin, bufferBeforeMin, bufferAfterMin } = input.service;
  const dur = durationMin * MIN;
  const before = bufferBeforeMin * MIN;
  const after = bufferAfterMin * MIN;

  const first = DateTime.fromISO(input.from, { zone: input.timezone }).startOf('day');
  const last = DateTime.fromISO(input.to, { zone: input.timezone }).startOf('day');
  if (!first.isValid || !last.isValid) throw new Error('invalid_date_range');

  const out: AvailableSlot[] = [];

  for (let day = first; day <= last; day = day.plus({ days: 1 })) {
    for (const pro of input.professionals) {
      for (const t of pro.templates) {
        if (!templateAppliesOn(t, day)) continue;
        const winStart = atLocal(day, t.start).toMillis();
        const winEnd = atLocal(day, t.end).toMillis();

        for (let s = winStart; s + dur <= winEnd; s += step) {
          if (s < earliest) continue;
          const block: Interval = { start: s - before, end: s + dur + after };
          if (!isFree(block, pro.busy)) continue;
          const res = pickResources(block, input.service, input.resources);
          if (!res) continue;
          out.push({
            startsAt: DateTime.fromMillis(s, { zone: input.timezone }).toISO({ suppressMilliseconds: true })!,
            endsAt: DateTime.fromMillis(s + dur, { zone: input.timezone }).toISO({ suppressMilliseconds: true })!,
            professionalId: pro.id,
            professionalName: pro.name,
            resourceIds: res,
          });
        }
      }
    }
  }

  // Ordena por horário e remove duplicatas (janelas sobrepostas na grade).
  const seen = new Set<string>();
  return out
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.professionalName.localeCompare(b.professionalName))
    .filter((s) => {
      const k = `${s.professionalId}|${s.startsAt}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

/** Intervalo bloqueado por um atendimento que começa em `startsAt` (usado na criação da reserva). */
export function blockFor(startsAt: Date, rules: Pick<ServiceRules, 'durationMin' | 'bufferBeforeMin' | 'bufferAfterMin'>): Interval {
  const s = startsAt.getTime();
  return { start: s - rules.bufferBeforeMin * MIN, end: s + (rules.durationMin + rules.bufferAfterMin) * MIN };
}
