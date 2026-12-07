import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { BlocksInput, allBlocks, freeBlocks, isoAt } from '../src/availability/blocks';

const TZ = 'America/Sao_Paulo';
const hours = [1, 2, 3, 4, 5, 6].flatMap((weekday) => [
  { weekday, period: 'manha' as const, start: '10:00', end: '13:00' },
  { weekday, period: 'tarde' as const, start: '13:00', end: '18:00' },
  { weekday, period: 'noite' as const, start: '18:00', end: '20:00' },
]);
// segunda, 07/12/2026, 08:00 em São Paulo
const now = new Date('2026-12-07T08:00:00-03:00');
const base = (o: Partial<BlocksInput> = {}): BlocksInput => ({
  now,
  timezone: TZ,
  from: '2026-12-08',
  to: '2026-12-08',
  blockMinutes: 15,
  hours,
  closures: [],
  minLeadMinutes: 60,
  horizonDays: 30,
  unitCapacity: 2,
  unitTaken: new Map(),
  services: [{ capacity: 3, taken: new Map() }],
  ...o,
});
const hm = (iso: string) => iso.slice(11, 16);
const ms = (local: string) => new Date(`${local}-03:00`).getTime();

describe('blocos de chegada', () => {
  it('fatia manhã, tarde e noite em blocos de 15 min (último às 12h45, 17h45, 19h45)', () => {
    const b = allBlocks(base());
    expect(b.filter((x) => x.period === 'manha').map((x) => hm(x.startsAt))).toEqual(
      ['10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45', '12:00', '12:15', '12:30', '12:45'],
    );
    expect(b.filter((x) => x.period === 'tarde')).toHaveLength(20);
    expect(b.filter((x) => x.period === 'noite').map((x) => hm(x.startsAt)).at(-1)).toBe('19:45');
    expect(b[0]).toMatchObject({ startsAt: '2026-12-08T10:00:00-03:00', endsAt: '2026-12-08T10:15:00-03:00', unitLeft: 2, serviceLeft: 3 });
  });

  it('domingo não abre', () => {
    expect(allBlocks(base({ from: '2026-12-13', to: '2026-12-13' }))).toEqual([]);
  });

  it('antecedência mínima corta os blocos de hoje', () => {
    const b = allBlocks(base({ now: new Date('2026-12-08T10:20:00-03:00') }));
    expect(hm(b[0].startsAt)).toBe('11:30'); // 10:20 + 60 min = 11:20 → próximo bloco 11:30
  });

  it('alcance da agenda', () => {
    expect(allBlocks(base({ from: '2027-01-06', to: '2027-01-06' }))).toHaveLength(40); // hoje + 30 dias: dentro
    expect(allBlocks(base({ from: '2027-01-07', to: '2027-01-07' }))).toEqual([]);
  });

  it('fechamento tira o trecho', () => {
    const b = allBlocks(base({ closures: [{ start: ms('2026-12-08T13:00'), end: ms('2026-12-08T18:00') }] }));
    expect(b.some((x) => x.period === 'tarde')).toBe(false);
    expect(b).toHaveLength(20);
  });

  it('vagas: lota pela unidade ou pelo procedimento', () => {
    const k1 = ms('2026-12-08T10:00');
    const k2 = ms('2026-12-08T10:15');
    const f = freeBlocks(
      base({ unitCapacity: 3, unitTaken: new Map([[k1, 3], [k2, 2]]), services: [{ capacity: 3, taken: new Map([[k2, 3]]) }] }),
    ).map((x) => hm(x.startsAt));
    expect(f).not.toContain('10:00'); // unidade cheia
    expect(f).not.toContain('10:15'); // procedimento cheio
    expect(f[0]).toBe('10:30');
  });

  it('sacola: o bloco precisa ter vaga em todos os procedimentos', () => {
    const k = ms('2026-12-08T10:00');
    const f = freeBlocks(base({ services: [{ capacity: 3, taken: new Map() }, { capacity: 1, taken: new Map([[k, 1]]) }] })).map((x) => hm(x.startsAt));
    expect(f[0]).toBe('10:15');
  });

  it('formata o horário igual ao luxon, inclusive com horário de verão', () => {
    for (const zone of ['America/Sao_Paulo', 'America/New_York', 'Asia/Kolkata']) {
      for (let k = 0; k < 400; k++) {
        const ms = Date.UTC(2026, 0, 1) + k * 23 * 3_600_000 + (k % 4) * 15 * 60_000;
        const dt = DateTime.fromMillis(ms, { zone });
        expect(isoAt(ms, dt.offset)).toBe(dt.toISO({ suppressMilliseconds: true }));
      }
    }
  });
});
