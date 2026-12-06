/**
 * Retenção pelo painel: quem pede para cancelar no WhatsApp é atendido pela equipe.
 * Remarcar mantém o pagamento; crédito guarda o valor; cancelar devolve; tudo com motivo registrado.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { at, nextDay } from './dates';

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp';
const DB_NAME = 'agendamento_retencao_e2e';
const DB_URL = ADMIN_URL.replace('/postgres?', `/${DB_NAME}?`);
const CLINIC = '22222222-2222-2222-2222-222222222222';
const SERVICE = '55555555-5555-5555-5555-555555555555';
const D1 = nextDay(2);
const D2 = nextDay(4);
const D3 = nextDay(2, 1);
const D4 = nextDay(4, 1);
const D5 = nextDay(5, 1);
const PHONE = '+5511977770001';

let app: { close(): Promise<void>; getHttpServer(): any; listen(p: number): Promise<unknown> };
let base: string;
let recepcao: string, luciana: string, cliente: string;

async function sql(url: string, text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(text, params);
  } finally {
    await c.end();
  }
}
async function call(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  return { status: r.status, body: t ? JSON.parse(t) : null };
}
let n = 0;
const idem = () => ({ 'idempotency-key': `ret-${Date.now()}-${n++}` });
const free = async (day: string) =>
  (await call('GET', `/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=${day}&to=${day}`)).body.slots.map((s: any) => new Date(s.starts_at).toISOString());
/** Vagas que sobram na unidade naquele bloco (visão da equipe). */
const left = async (day: string, hhmm: string) =>
  (await call('GET', `/staff/availability?service_id=${SERVICE}&from=${day}&to=${day}`, undefined, recepcao)).body.slots.find((s: any) => iso(s.starts_at) === iso(at(day, hhmm)))?.unit_left ?? 0;
const iso = (s: string) => new Date(s).toISOString();

async function paidSiteBooking(starts: string) {
  const r = await call('POST', '/appointments', { clinic_id: CLINIC, service_id: SERVICE, starts_at: starts, cancel_policy_version: 1 }, cliente, idem());
  expect(r.status).toBe(201);
  await call('POST', `/dev/payments/${r.body.payment.id}/simulate`, { status: 'approved' });
  return r.body.id as string;
}

beforeAll(async () => {
  await sql(ADMIN_URL, `DROP DATABASE IF EXISTS ${DB_NAME}`);
  await sql(ADMIN_URL, `CREATE DATABASE ${DB_NAME}`);
  process.env.DATABASE_URL = DB_URL;
  process.env.MIN_LEAD_MINUTES = '0';
  process.env.OTP_DEMO = 'true';
  process.env.HOLD_EXPIRER = 'off';
  const { migrate } = require('../dist/db/migrate');
  await migrate(join(__dirname, '..', 'db', 'migrations'));
  await sql(DB_URL, readFileSync(join(__dirname, '..', 'db', 'seeds', 'dev.sql'), 'utf8'));
  const { hashPassword } = require('../dist/staff/staff-auth');
  const org = (await sql(DB_URL, 'SELECT organization_id FROM clinic WHERE id = $1', [CLINIC])).rows[0].organization_id;
  for (const [name, email, role] of [
    ['Recepção', 'recepcao@ret.test', 'recepcao'],
    ['Luciana', 'luciana@ret.test', 'vendedor'],
  ]) {
    await sql(DB_URL, `INSERT INTO staff_user (organization_id, name, email, role, password_hash) VALUES ($1,$2,$3,$4,$5)`, [org, name, email, role, await hashPassword('senha-de-teste-1')]);
  }
  const { createApp } = require('../dist/main');
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/v1`;
  recepcao = (await call('POST', '/staff/login', { email: 'recepcao@ret.test', password: 'senha-de-teste-1' })).body.access_token;
  luciana = (await call('POST', '/staff/login', { email: 'luciana@ret.test', password: 'senha-de-teste-1' })).body.access_token;
  await call('POST', `/clinics/${CLINIC}/leads`, { name: 'Carla Dias', phone_e164: PHONE, email: 'carla@example.com', consents: ['service'], terms_version: 't' });
  const otp = await call('POST', '/otp', { phone_e164: PHONE });
  cliente = (await call('POST', '/otp/verify', { phone_e164: PHONE, code: otp.body.demo_code })).body.access_token;
}, 60_000);

afterAll(async () => {
  await app?.close();
});

describe('Retenção pelo painel', () => {
  let id: string;

  it('cliente que fica com a reserva: contato registrado, nada muda', async () => {
    id = await paidSiteBooking(at(D1, '10:00'));
    const r = await call('POST', `/staff/appointments/${id}/retention`, { outcome: 'mantido', reason: 'medo', note: 'explicamos o pós' }, recepcao);
    expect(r.status).toBe(200);
    expect(r.body.appointment).toMatchObject({ status: 'confirmed', last_contact: { outcome: 'mantido', reason: 'medo', by: 'Recepção' } });
  });

  it('vendas não opera a retenção', async () => {
    expect((await call('POST', `/staff/appointments/${id}/retention`, { outcome: 'mantido', reason: 'medo' }, luciana)).status).toBe(403);
  });

  it('remarcar mostra o próprio horário como livre e mantém o pagamento', async () => {
    const opt = await call('GET', `/staff/appointments/${id}/reschedule-options?day=${D1}`, undefined, recepcao);
    expect(opt.body.slots.map((s: any) => iso(s.starts_at))).toContain(iso(at(D1, '10:00')));
    expect(await left(D1, '10:00')).toBe(1);

    const r = await call('POST', `/staff/appointments/${id}/retention`, { outcome: 'remarcado', reason: 'agenda', starts_at: at(D2, '11:00') }, recepcao);
    expect(r.status).toBe(200);
    expect(r.body.appointment).toMatchObject({ status: 'confirmed', starts_at: iso(at(D2, '11:00')), payment_status: 'approved', paid_cents: 150000 });
    expect(await left(D1, '10:00')).toBe(2);
    expect(await left(D2, '11:00')).toBe(1);

    const vista = await call('GET', `/appointments/${id}`, undefined, cliente);
    expect(vista.body.starts_at).toBe(iso(at(D2, '11:00')));
    const h = await call('GET', `/staff/appointments/${id}/contacts`, undefined, recepcao);
    expect(h.body.data[0]).toMatchObject({ outcome: 'remarcado', reason: 'agenda', from_starts_at: iso(at(D1, '10:00')), to_starts_at: iso(at(D2, '11:00')) });
  });

  let creditId: string;
  it('converter em crédito: libera o horário sem estorno e guarda o valor', async () => {
    const r = await call('POST', `/staff/appointments/${id}/retention`, { outcome: 'credito', reason: 'imprevisto' }, recepcao);
    expect(r.status).toBe(200);
    expect(r.body.appointment).toMatchObject({ status: 'canceled', payment_status: 'approved', credit_issued_cents: 150000 });
    expect(r.body.credit.amount_cents).toBe(150000);
    creditId = r.body.credit.id;
    expect(await left(D2, '11:00')).toBe(2);
    expect((await call('POST', `/staff/appointments/${id}/retention`, { outcome: 'credito', reason: 'imprevisto' }, recepcao)).status).toBe(409);
  });

  it('vendas encontra o crédito pelo WhatsApp da cliente e usa numa nova reserva, uma vez só', async () => {
    const c = await call('GET', `/staff/credits?phone_e164=${encodeURIComponent(PHONE)}`, undefined, luciana);
    expect(c.body.data).toEqual([expect.objectContaining({ id: creditId, amount_cents: 150000, customer_name: 'Carla Dias' })]);
    const body = { service_id: SERVICE, starts_at: at(D3, '10:00'), customer: { name: 'Carla Dias', phone_e164: PHONE }, credit_id: creditId };
    const r = await call('POST', '/staff/appointments', body, luciana, idem());
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'confirmed', payment_at_clinic: false, credit_used_cents: 150000 });
    expect((await call('GET', `/staff/credits?phone_e164=${encodeURIComponent(PHONE)}`, undefined, luciana)).body.data).toEqual([]);
    const again = await call('POST', '/staff/appointments', { ...body, starts_at: at(D4, '10:00') }, luciana, idem());
    expect(again.status).toBe(409);
  });

  it('reserva paga na clínica não vira crédito; cancelar não gera estorno', async () => {
    const av = await call('GET', `/staff/availability?service_id=${SERVICE}&from=${D4}&to=${D4}`, undefined, luciana);
    const b = await call('POST', '/staff/appointments', { service_id: SERVICE, starts_at: av.body.slots[0].starts_at, customer: { name: 'Rita', phone_e164: '+5511977770002' } }, luciana, idem());
    expect((await call('POST', `/staff/appointments/${b.body.id}/retention`, { outcome: 'credito', reason: 'preco' }, recepcao)).body.code).toBe('nothing_paid');
    const c = await call('POST', `/staff/appointments/${b.body.id}/retention`, { outcome: 'cancelado', reason: 'preco', note: 'achou caro' }, recepcao);
    expect(c.body.appointment.status).toBe('canceled');
    expect(c.body.refund).toBeNull();
  });

  it('cancelar reserva paga devolve o valor e fica registrado', async () => {
    const pid = await paidSiteBooking(at(D5, '10:00'));
    const r = await call('POST', `/staff/appointments/${pid}/retention`, { outcome: 'cancelado', reason: 'saude' }, recepcao);
    expect(r.body.refund).toMatchObject({ amount_cents: 150000, status: 'approved' });
  });

  it('relatório de retenção por resultado, motivo e pessoa', async () => {
    const r = await call('GET', '/staff/retention?from=2026-01-01&to=2100-12-31', undefined, recepcao);
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.by_outcome.map((x: any) => [x.outcome, x.n]));
    expect(by).toEqual({ mantido: 1, remarcado: 1, credito: 1, cancelado: 2 });
    expect(r.body.by_staff.every((x: any) => x.name === 'Recepção')).toBe(true);
    expect(r.body.recent.length).toBe(5);
  });
});
