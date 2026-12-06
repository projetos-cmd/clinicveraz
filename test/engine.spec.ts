import { describe, expect, it } from 'vitest';
import { computeAvailability, EngineInput, Interval } from '../src/availability/engine';

const TZ = 'America/Sao_Paulo';
// Terça, 01/12/2026 = weekday 2. "Agora" bem antes, para a antecedência não interferir.
const NOW = new Date('2026-11-20T12:00:00-03:00');
const at = (hhmm: string, day = '2026-12-01') => new Date(`${day}T${hhmm}:00-03:00`).getTime();
const iv = (a: string, b: string, day?: string): Interval => ({ start: at(a, day), end: at(b, day) });

function base(over: Partial<EngineInput> = {}): EngineInput {
  return {
    now: NOW,
    timezone: TZ,
    from: '2026-12-01',
    to: '2026-12-01',
    service: { durationMin: 45, bufferBeforeMin: 0, bufferAfterMin: 15, requirements: [] },
    professionals: [{ id: 'p1', name: 'Dra. A', templates: [{ weekday: 2, start: '09:00', end: '12:00' }], busy: [] }],
    resources: [],
    ...over,
  };
}
const starts = (slots: { startsAt: string }[]) => slots.map((s) => s.startsAt.slice(11, 16));

describe('computeAvailability', () => {
  it('gera inícios a cada 15 min em que o procedimento cabe na janela', () => {
    const r = computeAvailability(base());
    // 45 min de procedimento numa janela 09:00–12:00 → último início 11:15
    expect(starts(r)[0]).toBe('09:00');
    expect(starts(r).at(-1)).toBe('11:15');
    expect(r).toHaveLength(10);
    expect(r[0].startsAt).toBe('2026-12-01T09:00:00-03:00');
    expect(r[0].endsAt).toBe('2026-12-01T09:45:00-03:00');
  });

  it('só aplica a grade no dia da semana certo', () => {
    const r = computeAvailability(base({ from: '2026-11-30', to: '2026-12-02' })); // seg a qua
    expect(new Set(r.map((s) => s.startsAt.slice(0, 10)))).toEqual(new Set(['2026-12-01']));
  });

  it('respeita ocupação existente considerando o buffer depois', () => {
    // Ocupado 10:00–10:45 (sem buffer gravado). Novo bloco = início..início+60min.
    const r = computeAvailability(
      base({ professionals: [{ id: 'p1', name: 'Dra. A', templates: [{ weekday: 2, start: '09:00', end: '12:00' }], busy: [iv('10:00', '10:45')] }] }),
    );
    const s = starts(r);
    expect(s).toContain('09:00'); // 09:00–10:00 encosta, não sobrepõe
    expect(s).not.toContain('09:15'); // 09:15–10:15 sobrepõe
    expect(s).not.toContain('10:30');
    expect(s).toContain('10:45');
  });

  it('respeita buffer antes', () => {
    const r = computeAvailability(
      base({
        service: { durationMin: 45, bufferBeforeMin: 15, bufferAfterMin: 0, requirements: [] },
        professionals: [{ id: 'p1', name: 'Dra. A', templates: [{ weekday: 2, start: '09:00', end: '12:00' }], busy: [iv('09:00', '10:00')] }],
      }),
    );
    expect(starts(r)).not.toContain('10:00'); // bloco começaria 09:45
    expect(starts(r)).toContain('10:15');
  });

  it('exige recurso livre (recurso composto)', () => {
    const service = { durationMin: 45, bufferBeforeMin: 0, bufferAfterMin: 0, requirements: [{ type: 'room' as const, quantity: 1 }] };
    const r = computeAvailability(
      base({
        service,
        resources: [
          { id: 'sala1', type: 'room', busy: [iv('09:00', '11:00')] },
          { id: 'sala2', type: 'room', busy: [iv('09:00', '10:00')] },
        ],
      }),
    );
    expect(starts(r)).not.toContain('09:00'); // as duas salas ocupadas
    const s1000 = r.find((s) => s.startsAt.includes('T10:00'));
    expect(s1000?.resourceIds).toEqual(['sala2']);
    const s1100 = r.find((s) => s.startsAt.includes('T11:00'));
    expect(s1100?.resourceIds).toEqual(['sala1']);
  });

  it('sem nenhum recurso do tipo exigido, não há horário', () => {
    const r = computeAvailability(
      base({ service: { durationMin: 45, bufferBeforeMin: 0, bufferAfterMin: 0, requirements: [{ type: 'equipment', quantity: 1 }] } }),
    );
    expect(r).toHaveLength(0);
  });

  it('aplica antecedência mínima a partir de agora', () => {
    const r = computeAvailability(base({ now: new Date('2026-12-01T08:30:00-03:00'), minLeadMin: 120 }));
    expect(starts(r)[0]).toBe('10:30');
  });

  it('combina profissionais e ordena por horário', () => {
    const r = computeAvailability(
      base({
        professionals: [
          { id: 'p2', name: 'Dra. B', templates: [{ weekday: 2, start: '09:00', end: '10:00' }], busy: [] },
          { id: 'p1', name: 'Dra. A', templates: [{ weekday: 2, start: '09:00', end: '10:00' }], busy: [] },
        ],
      }),
    );
    expect(r.map((s) => `${s.startsAt.slice(11, 16)} ${s.professionalName}`)).toEqual(['09:00 Dra. A', '09:00 Dra. B', '09:15 Dra. A', '09:15 Dra. B']);
  });

  it('respeita validade da grade', () => {
    const r = computeAvailability(
      base({ professionals: [{ id: 'p1', name: 'Dra. A', templates: [{ weekday: 2, start: '09:00', end: '12:00', validFrom: '2026-12-02' }], busy: [] }] }),
    );
    expect(r).toHaveLength(0);
  });

  it('exceção de dia inteiro (férias) zera o dia', () => {
    const r = computeAvailability(
      base({ professionals: [{ id: 'p1', name: 'Dra. A', templates: [{ weekday: 2, start: '09:00', end: '12:00' }], busy: [iv('00:00', '23:59')] }] }),
    );
    expect(r).toHaveLength(0);
  });
});
