import { DateTime } from 'luxon';

const TZ = 'America/Sao_Paulo';

/**
 * Próximo dia da semana (1 = segunda … 6 = sábado) a pelo menos 2 dias de hoje.
 * Os testes usam datas reais próximas: cabem no alcance de 30 dias da agenda e não envelhecem.
 */
export function nextDay(weekday: number, extraWeeks = 0): string {
  let d = DateTime.now().setZone(TZ).startOf('day').plus({ days: 2 });
  while (d.weekday !== weekday) d = d.plus({ days: 1 });
  return d.plus({ weeks: extraWeeks }).toISODate()!;
}

/** Horário local da unidade como ISO com fuso. */
export const at = (day: string, hm: string) => DateTime.fromISO(`${day}T${hm}`, { zone: TZ }).toISO({ suppressMilliseconds: true })!;
export const iso = (s: string) => new Date(s).toISOString();
/** HH:MM local de um ISO qualquer. */
export const hm = (s: string) => DateTime.fromISO(s).setZone(TZ).toFormat('HH:mm');
