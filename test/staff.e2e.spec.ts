/**
 * Painel da equipe, ponta a ponta contra Postgres real: login, papéis, procedimentos, reserva sem pagamento, agenda.
 * Datas em 2099: a semana de 1 a 4 de dezembro de 2099 tem Ana (ter/qui 9-12) e Bia (qua 14-18).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp';
const DB_NAME = 'agendamento_staff_e2e';
const DB_URL = ADMIN_URL.replace('/postgres?', `/${DB_NAME}?`);
const CLINIC = '22222222-2222-2222-2222-222222222222';
const HIALURONICO = '55555555-5555-5555-5555-555555555555';
const ANA = '33333333-3333-3333-3333-333333333331';
const ADMIN_EMAIL = 'admin@veraz.test';
const ADMIN_PW = 'senha-forte-do-admin';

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
async function call(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}
const login = async (email: string, password: string) => (await call('POST', '/staff/login', { email, password })).body.access_token as string;
let key = 0;
const idem = () => ({ 'idempotency-key': `staff-test-${Date.now()}-${key++}` });

let admin: string, luciana: string, recepcao: string;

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
  process.env.ADMIN_EMAIL = ADMIN_EMAIL;
  process.env.ADMIN_INITIAL_PASSWORD = ADMIN_PW;
  await migrate(join(__dirname, '..', 'db', 'migrations')); // cria o primeiro administrador
  delete process.env.ADMIN_INITIAL_PASSWORD;
  const { createApp } = require('../dist/main');
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/v1`;
}, 60_000);

afterAll(async () => {
  await app?.close();
});

describe('Painel da equipe', () => {
  it('login do administrador e acesso a todas as áreas', async () => {
    expect((await call('POST', '/staff/login', { email: ADMIN_EMAIL, password: 'errada-errada' })).status).toBe(401);
    const r = await call('POST', '/staff/login', { email: 'ADMIN@veraz.test', password: ADMIN_PW });
    expect(r.status).toBe(200);
    expect(r.body.user).toMatchObject({ role: 'admin', permissions: ['catalogo', 'reservar', 'agenda', 'operar_agenda', 'equipe'] });
    expect(r.body.user.clinics[0].id).toBe(CLINIC);
    admin = r.body.access_token;
  });

  it('administrador cadastra a equipe com papéis', async () => {
    const weak = await call('POST', '/staff/users', { name: 'X', email: 'x@veraz.test', role: 'vendedor', password: 'curta' }, admin);
    expect(weak.status).toBe(400);
    const l = await call('POST', '/staff/users', { name: 'Luciana', email: 'luciana@veraz.test', role: 'vendedor', password: 'luciana-123456' }, admin);
    expect(l.status).toBe(201);
    expect((await call('POST', '/staff/users', { name: 'Outra', email: 'LUCIANA@veraz.test', role: 'vendedor', password: 'luciana-123456' }, admin)).status).toBe(409);
    expect((await call('POST', '/staff/users', { name: 'Recepção', email: 'recepcao@veraz.test', role: 'recepcao', password: 'recepcao-123456' }, admin)).status).toBe(201);
    luciana = await login('luciana@veraz.test', 'luciana-123456');
    recepcao = await login('recepcao@veraz.test', 'recepcao-123456');
    expect((await call('GET', '/staff/users', undefined, admin)).body.data).toHaveLength(3);
  });

  it('cada papel só entra na sua área', async () => {
    expect((await call('GET', '/staff/services', undefined, luciana)).status).toBe(200); // lista para reservar
    expect((await call('POST', '/staff/services', { name: 'Teste', duration_min: 30, price_cents: 100 }, luciana)).status).toBe(403);
    expect((await call('GET', '/staff/users', undefined, luciana)).status).toBe(403);
    expect((await call('GET', '/staff/users', undefined, recepcao)).status).toBe(403);
    expect((await call('GET', '/staff/agenda?from=2099-12-01&to=2099-12-07', undefined, recepcao)).status).toBe(200);
    expect((await call('GET', '/staff/me')).status).toBe(401);
  });

  it('token de cliente não abre o painel', async () => {
    const phone = '+5511955550001';
    await call('POST', `/clinics/${CLINIC}/leads`, { name: 'Cliente', phone_e164: phone, consents: ['service'], terms_version: 't' });
    const otp = await call('POST', '/otp', { phone_e164: phone });
    const v = await call('POST', '/otp/verify', { phone_e164: phone, code: otp.body.demo_code });
    expect((await call('GET', '/staff/me', undefined, v.body.access_token)).status).toBe(401);
    expect((await call('GET', '/appointments/00000000-0000-0000-0000-000000000000', undefined, admin)).status).toBe(401);
  });

  it('procedimentos: criar, mudar preço e remover refletem no site', async () => {
    const c = await call(
      'POST',
      '/staff/services',
      { name: 'Toxina botulínica', category: 'injetavel', duration_min: 30, buffer_after_min: 10, price_cents: 120000, bookable_online: true, needs_room: true, professional_ids: [ANA] },
      admin,
    );
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ name: 'Toxina botulínica', price_cents: 120000, needs_room: true, professional_ids: [ANA] });
    const site = async () => (await call('GET', `/clinics/${CLINIC}/services`)).body.data as Array<{ id: string; price_cents: number }>;
    expect((await site()).find((s) => s.id === c.body.id)?.price_cents).toBe(120000);

    const p = await call('PATCH', `/staff/services/${c.body.id}`, { price_cents: 99000 }, admin);
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ price_cents: 99000, duration_min: 30, professional_ids: [ANA] });
    expect((await site()).find((s) => s.id === c.body.id)?.price_cents).toBe(99000);

    const av = await call('GET', `/clinics/${CLINIC}/availability?service_id=${c.body.id}&from=2099-12-01&to=2099-12-01`);
    expect(av.body.slots.length).toBeGreaterThan(0);

    expect((await call('DELETE', `/staff/services/${c.body.id}`, undefined, admin)).status).toBe(204);
    expect((await site()).find((s) => s.id === c.body.id)).toBeUndefined();
    expect((await call('GET', '/staff/services', undefined, admin)).body.data.find((s: any) => s.id === c.body.id)).toBeUndefined();
  });

  let bookingId: string;
  it('vendas: Luciana reserva sem pagamento e o horário sai do site', async () => {
    const av = await call('GET', `/staff/availability?service_id=${HIALURONICO}&from=2099-12-01&to=2099-12-01&professional_id=${ANA}`, undefined, luciana);
    expect(av.status).toBe(200);
    const slot = av.body.slots[0];
    const body = {
      service_id: HIALURONICO,
      professional_id: ANA,
      starts_at: slot.starts_at,
      customer: { name: 'Paula Lima', phone_e164: '+5511966660001', email: '' },
      price_cents: 135000,
      notes: 'fechou no Instagram, paga na clínica',
    };
    const r = await call('POST', '/staff/appointments', body, luciana, idem());
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'confirmed', payment_at_clinic: true, price_cents: 135000, booked_by: 'Luciana', customer_name: 'Paula Lima', payment_status: null });
    bookingId = r.body.id;

    const again = await call('POST', '/staff/appointments', body, luciana, idem());
    expect(again.status).toBe(409);
    const site = await call('GET', `/clinics/${CLINIC}/availability?service_id=${HIALURONICO}&from=2099-12-01&to=2099-12-01`);
    expect(site.body.slots.map((s: any) => s.starts_at)).not.toContain(slot.starts_at);
    expect((await call('POST', '/staff/appointments', body, recepcao, idem())).status).toBe(409); // recepção também reserva
  });

  it('recepção: agenda macro, check-in, conclusão e cancelamento', async () => {
    const ag = await call('GET', '/staff/agenda?from=2099-11-30&to=2099-12-06', undefined, recepcao);
    expect(ag.status).toBe(200);
    expect(ag.body.professionals.map((p: any) => p.name)).toEqual(expect.arrayContaining([expect.stringContaining('Ana'), expect.stringContaining('Bia')]));
    expect(ag.body.hours.length).toBeGreaterThan(0);
    expect(ag.body.data.find((a: any) => a.id === bookingId)).toMatchObject({ customer_phone: '+5511966660001', service_name: 'Ácido hialurônico 1 ml' });

    expect((await call('POST', `/staff/appointments/${bookingId}/status`, { status: 'in_service' }, luciana)).status).toBe(403);
    expect((await call('POST', `/staff/appointments/${bookingId}/status`, { status: 'in_service' }, recepcao)).body.appointment.status).toBe('in_service');
    expect((await call('POST', `/staff/appointments/${bookingId}/status`, { status: 'no_show' }, recepcao)).status).toBe(409);
    expect((await call('POST', `/staff/appointments/${bookingId}/status`, { status: 'completed' }, recepcao)).body.appointment.status).toBe('completed');

    const av = await call('GET', `/staff/availability?service_id=${HIALURONICO}&from=2099-12-03&to=2099-12-03&professional_id=${ANA}`, undefined, recepcao);
    const b = await call(
      'POST',
      '/staff/appointments',
      { service_id: HIALURONICO, professional_id: ANA, starts_at: av.body.slots[0].starts_at, customer: { name: 'Rita', phone_e164: '+5511966660002' } },
      recepcao,
      idem(),
    );
    const cancel = await call('POST', `/staff/appointments/${b.body.id}/status`, { status: 'canceled', reason: 'cliente pediu' }, recepcao);
    expect(cancel.body.appointment.status).toBe('canceled');
    expect(cancel.body.refund).toBeNull();
    const free = await call('GET', `/staff/availability?service_id=${HIALURONICO}&from=2099-12-03&to=2099-12-03&professional_id=${ANA}`, undefined, recepcao);
    expect(free.body.slots[0].starts_at).toBe(av.body.slots[0].starts_at);
  });

  it('administrador: desativa acesso na hora e não fica sem administrador', async () => {
    const users = (await call('GET', '/staff/users', undefined, admin)).body.data;
    const me = users.find((u: any) => u.role === 'admin');
    expect((await call('PATCH', `/staff/users/${me.id}`, { active: false }, admin)).status).toBe(409);
    const lu = users.find((u: any) => u.email === 'luciana@veraz.test');
    expect((await call('PATCH', `/staff/users/${lu.id}`, { active: false }, admin)).body.active).toBe(false);
    expect((await call('GET', '/staff/me', undefined, luciana)).status).toBe(401);
  });

  it('bloqueia depois de 5 senhas erradas', async () => {
    for (let i = 0; i < 5; i++) expect((await call('POST', '/staff/login', { email: 'recepcao@veraz.test', password: 'errada-' + i })).status).toBe(401);
    expect((await call('POST', '/staff/login', { email: 'recepcao@veraz.test', password: 'recepcao-123456' })).status).toBe(429);
  });

  it('troca de senha pela própria pessoa', async () => {
    expect((await call('POST', '/staff/me/password', { current_password: 'errada', new_password: 'nova-senha-123' }, admin)).status).toBe(401);
    expect((await call('POST', '/staff/me/password', { current_password: ADMIN_PW, new_password: 'nova-senha-123' }, admin)).status).toBe(200);
    expect(await login(ADMIN_EMAIL, 'nova-senha-123')).toBeTruthy();
  });
});
