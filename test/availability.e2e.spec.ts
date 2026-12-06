/**
// Datas em 2099 de propósito: a API não oferece horários no passado, e o teste não pode envelhecer.
 * Ponta a ponta contra Postgres real.
 * Requer: `npm run build` antes e TEST_DATABASE_URL apontando para um banco descartável.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp';
const DB_NAME = 'agendamento_e2e';
const DB_URL = ADMIN_URL.replace('/postgres?', `/${DB_NAME}?`);

const CLINIC = '22222222-2222-2222-2222-222222222222';
const SERVICE = '55555555-5555-5555-5555-555555555555';
const ANA = '33333333-3333-3333-3333-333333333331';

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
  process.env.MIN_LEAD_MINUTES = '0';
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
      expect.objectContaining({ id: SERVICE, name: 'Ácido hialurônico 1 ml', price_cents: 150000, deposit_cents: 150000, requires_anamnesis: true }),
    ]);
  });

  it('GET /availability lista os blocos da grade (terça 01/12, Dra. Ana 09–12)', async () => {
    const r = await get(`/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=2099-12-01&to=2099-12-01`);
    expect(r.status).toBe(200);
    expect(r.body.timezone).toBe('America/Sao_Paulo');
    const s = r.body.slots.map((x: any) => x.starts_at.slice(11, 16));
    expect(s[0]).toBe('09:00');
    expect(s.at(-1)).toBe('11:15');
    expect(r.body.slots[0]).toMatchObject({ professional_id: ANA, professional_name: 'Dra. Ana (dev)', ends_at: '2099-12-01T09:45:00-03:00' });
  });

  it('uma reserva ativa tira o horário da lista (e respeita o buffer de 15 min)', async () => {
    await sql(
      DB_URL,
      `INSERT INTO customer (id, organization_id, name, phone_e164) VALUES ('66666666-6666-6666-6666-666666666666','11111111-1111-1111-1111-111111111111','Teste','+5511900000000');
       INSERT INTO appointment (id, clinic_id, customer_id, service_id, professional_id, starts_at, ends_at, status, channel, price_cents, deposit_cents)
       VALUES ('77777777-7777-7777-7777-777777777777','${CLINIC}','66666666-6666-6666-6666-666666666666','${SERVICE}','${ANA}',
               '2099-12-01T10:00-03:00','2099-12-01T10:45-03:00','confirmed','site',150000,30000);
       INSERT INTO appointment_slot VALUES ('77777777-7777-7777-7777-777777777777','${CLINIC}','professional','${ANA}','[2099-12-01T10:00-03:00,2099-12-01T11:00-03:00)',true);`,
    );
    const r = await get(`/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=2099-12-01&to=2099-12-01`);
    const s = r.body.slots.map((x: any) => x.starts_at.slice(11, 16));
    expect(s).toContain('09:00'); // 09:00–10:00 com buffer encosta em 10:00
    expect(s).not.toContain('09:15');
    expect(s).not.toContain('10:00');
    expect(s).not.toContain('10:45');
    expect(s).toContain('11:00');
  });

  it('as duas salas ocupadas bloqueiam o horário mesmo com profissional livre', async () => {
    await sql(
      DB_URL,
      `INSERT INTO schedule_exception (clinic_id, resource_type, resource_id, during, reason) VALUES
       ('${CLINIC}','room','44444444-4444-4444-4444-444444444441','[2099-12-01T09:00-03:00,2099-12-01T10:00-03:00)','manutenção'),
       ('${CLINIC}','room','44444444-4444-4444-4444-444444444442','[2099-12-01T09:00-03:00,2099-12-01T10:00-03:00)','manutenção');`,
    );
    const r = await get(`/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=2099-12-01&to=2099-12-01`);
    const s = r.body.slots.map((x: any) => x.starts_at.slice(11, 16));
    expect(s).not.toContain('09:00');
    expect(s).toContain('11:00');
  });

  it('semana inteira traz terça e quinta (Ana) e quarta (Bia)', async () => {
    const r = await get(`/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=2099-11-30&to=2099-12-06`);
    const days = new Set(r.body.slots.map((x: any) => x.starts_at.slice(0, 10)));
    expect(days).toEqual(new Set(['2099-12-01', '2099-12-02', '2099-12-03']));
    const wed = r.body.slots.filter((x: any) => x.starts_at.startsWith('2099-12-02'));
    expect(new Set(wed.map((x: any) => x.professional_name))).toEqual(new Set(['Dra. Bia (dev)']));
  });

  it('erros seguem problem+json com code estável', async () => {
    const bad = await get(`/clinics/${CLINIC}/availability?service_id=x&from=2099-12-01&to=2099-12-01`);
    expect(bad.status).toBe(400);
    expect(bad.type).toContain('application/problem+json');
    expect(bad.body.code).toBe('invalid_request');

    const range = await get(`/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=2099-12-01&to=2100-02-01`);
    expect(range.status).toBe(400);

    const nf = await get(`/clinics/99999999-9999-9999-9999-999999999999`);
    expect(nf.status).toBe(404);
    expect(nf.body.code).toBe('not_found');

    const svc = await get(`/clinics/${CLINIC}/availability?service_id=99999999-9999-9999-9999-999999999999&from=2099-12-01&to=2099-12-01`);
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
    expect(await home.text()).toContain('/app.js');
    expect((await fetch(root + '/app.js')).status).toBe(200);
    const logo = await fetch(root + '/brand/veraz-horizontal.svg');
    expect(logo.status).toBe(200);
    expect(logo.headers.get('content-type')).toContain('svg');
    expect((await fetch(root + '/v1/health')).status).toBe(200);
  });
});
