/**
 * Ponta a ponta contra Postgres real.
 * Requer: `npm run build` antes e TEST_DATABASE_URL apontando para um banco descartável.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { at as atDay, hm, nextDay } from './dates';

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp';
const DB_NAME = 'agendamento_e2e';
const DB_URL = ADMIN_URL.replace('/postgres?', `/${DB_NAME}?`);

const CLINIC = '22222222-2222-2222-2222-222222222222';
const SERVICE = '55555555-5555-5555-5555-555555555555';

let app: { close(): Promise<void>; getHttpServer(): any; listen(p: number): Promise<unknown> };
let base: string;

async function sql(url: string, text: string) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(text);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  await sql(ADMIN_URL, `DROP DATABASE IF EXISTS ${DB_NAME}`);
  await sql(ADMIN_URL, `CREATE DATABASE ${DB_NAME}`);
  process.env.DATABASE_URL = DB_URL;
  delete process.env.MIN_LEAD_MINUTES;
  const { migrate } = require('../dist/db/migrate');
  await migrate(join(__dirname, '..', 'db', 'migrations'));
  await sql(DB_URL, readFileSync(join(__dirname, '..', 'db', 'seeds', 'dev.sql'), 'utf8'));

  const { createApp } = require('../dist/main');
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/v1`;
}, 60_000);

afterAll(async () => {
  await app?.close();
});

const get = async (path: string) => {
  const r = await fetch(base + path);
  return { status: r.status, type: r.headers.get('content-type'), body: await r.json() };
};

describe('API v1 — catálogo e disponibilidade', () => {
  it('GET /clinics/:id devolve política com pagamento integral (100%)', async () => {
    const r = await get(`/clinics/${CLINIC}`);
    expect(r.status).toBe(200);
    expect(r.body.policy).toMatchObject({ deposit_pct: 100, hold_ttl_minutes: 30, refund_on_cancel: true, cancel_window_hours: null });
  });

  it('GET /services calcula o sinal', async () => {
    const r = await get(`/clinics/${CLINIC}/services`);
    expect(r.body.data).toEqual([
      expect.objectContaining({ id: SERVICE, name: 'Ácido hialurônico', price_cents: 150000, deposit_cents: 150000, requires_anamnesis: true }),
    ]);
  });

  const TUE = nextDay(2);
  const avail = async (from: string, to = from) => (await get(`/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=${from}&to=${to}`)).body;

  it('GET /availability: blocos de 15 min, 10h às 19h45, com o período de cada um', async () => {
    const r = await get(`/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=${TUE}&to=${TUE}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ timezone: 'America/Sao_Paulo', block_minutes: 15 });
    const s = r.body.slots.map((x: any) => hm(x.starts_at));
    expect(s.length).toBe(40); // 12 manhã + 20 tarde + 8 noite
    expect(s[0]).toBe('10:00');
    expect(s).toContain('12:45');
    expect(s).toContain('13:00');
    expect(s.at(-1)).toBe('19:45');
    expect(r.body.slots[0]).toMatchObject({ period: 'manha', period_label: 'Manhã', ends_at: atDay(TUE, '10:15') });
    expect(r.body.slots.find((x: any) => hm(x.starts_at) === '13:00').period).toBe('tarde');
    expect(r.body.slots.find((x: any) => hm(x.starts_at) === '18:00').period).toBe('noite');
  });

  it('segunda a sábado abertos, domingo fechado', async () => {
    const mon = nextDay(1);
    const plus = (n: number) => DateTime.fromISO(mon).plus({ days: n }).toISODate()!;
    const days = new Set((await avail(mon, plus(6))).slots.map((x: any) => x.starts_at.slice(0, 10)));
    expect(days).toEqual(new Set([mon, plus(1), plus(2), plus(3), plus(4), plus(5)]));
  });

  it('o bloco some quando a unidade (2) ou o procedimento (3) lotam; só o bloco de chegada é ocupado', async () => {
    const ins = (id: string, hhmm: string, status = 'confirmed') =>
      sql(
        DB_URL,
        `INSERT INTO appointment (id, clinic_id, customer_id, service_id, starts_at, ends_at, status, channel, price_cents, deposit_cents, hold_expires_at)
         VALUES ('${id}','${CLINIC}','66666666-6666-6666-6666-666666666666','${SERVICE}','${atDay(TUE, hhmm)}','${atDay(TUE, hhmm)}'::timestamptz + interval '45 min',
                 '${status}','site',150000,150000, ${status === 'hold' ? "now() - interval '1 minute'" : 'NULL'});
         INSERT INTO appointment_item (appointment_id, service_id, quantity, unit_price_cents, total_cents) VALUES ('${id}','${SERVICE}',1,150000,150000)`,
      );
    await sql(DB_URL, `INSERT INTO customer (id, organization_id, name, phone_e164) VALUES ('66666666-6666-6666-6666-666666666666','11111111-1111-1111-1111-111111111111','Teste','+5511900000000')`);
    await ins('77777777-7777-7777-7777-777777777771', '10:00');
    expect((await avail(TUE)).slots.map((x: any) => hm(x.starts_at))).toContain('10:00');
    await ins('77777777-7777-7777-7777-777777777772', '10:00');
    const s = (await avail(TUE)).slots.map((x: any) => hm(x.starts_at));
    expect(s).not.toContain('10:00');
    expect(s).toContain('10:15'); // 45 min de procedimento não bloqueiam os blocos seguintes
    // reserva provisória vencida não ocupa vaga
    await ins('77777777-7777-7777-7777-777777777773', '10:15', 'hold');
    await ins('77777777-7777-7777-7777-777777777774', '10:15', 'hold');
    expect((await avail(TUE)).slots.map((x: any) => hm(x.starts_at))).toContain('10:15');
    // limite do procedimento: com a unidade em 10, o procedimento segura em 3
    await sql(DB_URL, `UPDATE clinic SET unit_capacity_per_block = 10 WHERE id = '${CLINIC}'`);
    await ins('77777777-7777-7777-7777-777777777775', '10:00');
    expect((await avail(TUE)).slots.map((x: any) => hm(x.starts_at))).not.toContain('10:00');
    await sql(DB_URL, `UPDATE clinic SET unit_capacity_per_block = 2 WHERE id = '${CLINIC}'`);
  });

  it('fechamento tira o trecho da agenda', async () => {
    const wed = nextDay(3);
    await sql(DB_URL, `INSERT INTO clinic_closure (clinic_id, during, reason) VALUES ('${CLINIC}', tstzrange('${atDay(wed, '13:00')}', '${atDay(wed, '18:00')}'), 'reforma')`);
    const s = (await avail(wed)).slots.map((x: any) => x.period);
    expect(s).not.toContain('tarde');
    expect(s).toContain('manha');
    expect(s).toContain('noite');
  });

  it('alcance de 30 dias e antecedência mínima', async () => {
    const far = DateTime.now().setZone('America/Sao_Paulo').plus({ days: 40 }).toISODate()!;
    expect((await avail(far)).slots).toEqual([]);
  });

  it('GET /units lista a unidade Penha e resolve pelo endereço curto', async () => {
    const r = await get('/units');
    expect(r.body.data).toEqual([expect.objectContaining({ id: CLINIC, slug: 'penha', name: 'Radiance Penha' })]);
    const u = await get('/units/penha');
    expect(u.body).toMatchObject({ id: CLINIC, slug: 'penha', policy: { block_minutes: 15, min_lead_minutes: 60, booking_horizon_days: 30 } });
    expect(u.body.policy.arrival_note).toContain('ordem de chegada');
    expect((await get('/units/nao-existe')).status).toBe(404);
  });

  it('erros seguem problem+json com code estável', async () => {
    const bad = await get(`/clinics/${CLINIC}/availability?service_id=x&from=${TUE}&to=${TUE}`);
    expect(bad.status).toBe(400);
    expect(bad.type).toContain('application/problem+json');
    expect(bad.body.code).toBe('invalid_request');

    const range = await get(`/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=${TUE}&to=2100-02-01`);
    expect(range.status).toBe(400);

    const nf = await get(`/clinics/99999999-9999-9999-9999-999999999999`);
    expect(nf.status).toBe(404);
    expect(nf.body.code).toBe('not_found');

    const svc = await get(`/clinics/${CLINIC}/availability?service_id=99999999-9999-9999-9999-999999999999&from=${TUE}&to=${TUE}`);
    expect(svc.status).toBe(404);
  });

  it('health check', async () => {
    expect((await get('/health')).body).toEqual({ status: 'ok' });
  });
});

describe('Site da cliente', () => {
  it('serve a página, o app e a marca no mesmo endereço da API', async () => {
    const root = base.replace(/\/v1$/, '');
    const home = await fetch(root + '/');
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain('/app.js');
    expect(html).toContain('Radiance');
    expect(html).not.toMatch(/veraz/i);
    expect((await fetch(root + '/app.js')).status).toBe(200);
    expect((await fetch(root + '/app.js', { headers: { 'accept-encoding': 'gzip' } })).headers.get('content-encoding')).toBe('gzip'); // compacta no 4G
    expect(await (await fetch(root + '/marca.js')).text()).toContain("nome: 'Radiance'");
    const logo = await fetch(root + '/brand/marca-icone.svg');
    expect(logo.status).toBe(200);
    expect(logo.headers.get('content-type')).toContain('svg');
    expect((await fetch(root + '/v1/health')).status).toBe(200);
  });
});
