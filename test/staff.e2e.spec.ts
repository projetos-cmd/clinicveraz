import { DateTime } from 'luxon';
/**
 * Painel da equipe, ponta a ponta contra Postgres real: login, papéis, procedimentos, reserva sem pagamento, agenda.
 * Datas reais próximas (terça e quinta que vêm), dentro do alcance de 30 dias da agenda.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { at, hm, nextDay } from './dates';

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp';
const DB_NAME = 'agendamento_staff_e2e';
const DB_URL = ADMIN_URL.replace('/postgres?', `/${DB_NAME}?`);
const CLINIC = '22222222-2222-2222-2222-222222222222';
const HIALURONICO = '55555555-5555-5555-5555-555555555555';
const TUE = nextDay(2);
const THU = DateTime.fromISO(TUE).plus({ days: 2 }).toISODate()!; // quinta da mesma semana
const ADMIN_EMAIL = 'admin@radiance.test';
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
    const r = await call('POST', '/staff/login', { email: 'ADMIN@radiance.test', password: ADMIN_PW });
    expect(r.status).toBe(200);
    expect(r.body.user).toMatchObject({ role: 'admin', permissions: ['catalogo', 'reservar', 'agenda', 'operar_agenda', 'equipe', 'unidades', 'fechamentos', 'remover_item', 'profissionais'] });
    expect(r.body.user.clinics[0].id).toBe(CLINIC);
    admin = r.body.access_token;
  });

  it('administrador cadastra a equipe com papéis', async () => {
    const weak = await call('POST', '/staff/users', { name: 'X', email: 'x@radiance.test', role: 'vendedor', password: 'curta' }, admin);
    expect(weak.status).toBe(400);
    // vendas e recepção trabalham numa unidade: sem unidade não cria
    expect((await call('POST', '/staff/users', { name: 'Sem unidade', email: 'su@radiance.test', role: 'vendedor', password: 'sem-unidade-1234' }, admin)).status).toBe(400);
    expect((await call('POST', '/staff/users', { name: 'Fora', email: 'fora@radiance.test', role: 'vendedor', password: 'sem-unidade-1234', clinic_ids: ['00000000-0000-0000-0000-000000000009'] }, admin)).status).toBe(400);
    const l = await call('POST', '/staff/users', { name: 'Luciana', email: 'luciana@radiance.test', role: 'vendedor', password: 'luciana-123456', clinic_ids: [CLINIC] }, admin);
    expect(l.status).toBe(201);
    expect((await call('POST', '/staff/users', { name: 'Outra', email: 'LUCIANA@radiance.test', role: 'vendedor', password: 'luciana-123456', clinic_ids: [CLINIC] }, admin)).status).toBe(409);
    expect((await call('POST', '/staff/users', { name: 'Recepção', email: 'recepcao@radiance.test', role: 'recepcao', password: 'recepcao-123456', clinic_ids: [CLINIC] }, admin)).status).toBe(201);
    luciana = await login('luciana@radiance.test', 'luciana-123456');
    recepcao = await login('recepcao@radiance.test', 'recepcao-123456');
    expect((await call('GET', '/staff/users', undefined, admin)).body.data).toHaveLength(3);
  });

  it('cada papel só entra na sua área', async () => {
    expect((await call('GET', '/staff/services', undefined, luciana)).status).toBe(200); // lista para reservar
    expect((await call('POST', '/staff/services', { name: 'Teste', duration_min: 30, price_cents: 100 }, luciana)).status).toBe(403);
    expect((await call('GET', '/staff/users', undefined, luciana)).status).toBe(403);
    expect((await call('GET', '/staff/users', undefined, recepcao)).status).toBe(403);
    expect((await call('GET', `/staff/agenda?from=${TUE}&to=${THU}`, undefined, recepcao)).status).toBe(200);
    expect((await call('GET', `/staff/agenda?from=${THU}&to=${TUE}`, undefined, recepcao)).status).toBe(400); // período invertido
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
      { name: 'Toxina botulínica', category: 'injetavel', duration_min: 30, buffer_after_min: 10, price_cents: 120000, bookable_online: true, capacity_per_block: 2 },
      admin,
    );
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ name: 'Toxina botulínica', price_cents: 120000, capacity_per_block: 2 });
    const site = async () => (await call('GET', `/clinics/${CLINIC}/services`)).body.data as Array<{ id: string; price_cents: number }>;
    expect((await site()).find((s) => s.id === c.body.id)?.price_cents).toBe(120000);

    const p = await call('PATCH', `/staff/services/${c.body.id}`, { price_cents: 99000 }, admin);
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ price_cents: 99000, duration_min: 30, capacity_per_block: 2 });
    expect((await site()).find((s) => s.id === c.body.id)?.price_cents).toBe(99000);

    const av = await call('GET', `/clinics/${CLINIC}/availability?service_id=${c.body.id}&from=${TUE}&to=${TUE}`);
    expect(av.body.slots.length).toBeGreaterThan(0);

    expect((await call('DELETE', `/staff/services/${c.body.id}`, undefined, admin)).status).toBe(204);
    expect((await site()).find((s) => s.id === c.body.id)).toBeUndefined();
    expect((await call('GET', '/staff/services', undefined, admin)).body.data.find((s: any) => s.id === c.body.id)).toBeUndefined();
  });

  it('ficha do procedimento: atributos aparecem no site e são iguais em todas as unidades', async () => {
    const u = await call('POST', '/staff/units', { name: 'Radiance Ficha', slug: 'ficha-teste', whatsapp_e164: '+5511900002222', hours: [{ weekday: 1, period: 'manha', start: '10:00', end: '12:00' }] }, admin);
    const base = { name: 'Bioestimulador', category: 'pele', duration_min: 40, bookable_online: true };
    const a = await call('POST', '/staff/services', { ...base, price_cents: 50000 }, admin);
    const b = await call('POST', `/staff/services?clinic_id=${u.body.id}`, { ...base, price_cents: 70000 }, admin);
    expect(b.status).toBe(201);
    const ficha = { info_session: '30 a 45 min', info_result: '12 a 18 meses, em média', info_recovery: 'Volta à rotina no mesmo dia', info_comfort: 'Anestésico tópico' };
    expect((await call('PATCH', `/staff/services/${a.body.id}`, ficha, admin)).body).toMatchObject(ficha);
    const outra = (await call('GET', `/staff/services?clinic_id=${u.body.id}`, undefined, admin)).body.data.find((s: any) => s.id === b.body.id);
    expect(outra).toMatchObject({ ...ficha, price_cents: 70000 }); // ficha replica; preço continua da unidade
    const site = (await call('GET', `/clinics/${CLINIC}/services`)).body.data.find((s: any) => s.id === a.body.id);
    expect(site.info).toEqual({ session: '30 a 45 min', result: '12 a 18 meses, em média', recovery: 'Volta à rotina no mesmo dia', comfort: 'Anestésico tópico' });
    expect((await call('PATCH', `/staff/services/${a.body.id}`, { info_result: 'x'.repeat(61) }, admin)).status).toBe(400);
    await call('DELETE', `/staff/services/${a.body.id}`, undefined, admin);
    await call('DELETE', `/staff/services/${b.body.id}?clinic_id=${u.body.id}`, undefined, admin);
    expect((await call('DELETE', `/staff/units/${u.body.id}`, undefined, admin)).status).toBe(204);
  });

  it('profissionais da unidade: só para registrar quem aplicou; desativar tira da lista sem apagar', async () => {
    expect((await call('POST', `/staff/units/${CLINIC}/professionals`, { name: 'Carla Souza' }, recepcao)).status).toBe(403);
    const c = await call('POST', `/staff/units/${CLINIC}/professionals`, { name: 'Carla Souza', council: 'CRBM', council_number: '12345', council_uf: 'sp' }, admin);
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ name: 'Carla Souza', council: 'CRBM', council_uf: 'SP', active: true, atendimentos: 0 });
    expect((await call('POST', `/staff/units/${CLINIC}/professionals`, { name: 'X', council: 'ABC' }, admin)).status).toBe(400);
    const ativos = async () => (await call('GET', '/staff/professionals', undefined, recepcao)).body.data.map((p: any) => p.name);
    expect(await ativos()).toContain('Carla Souza');
    expect((await call('PATCH', `/staff/units/${CLINIC}/professionals/${c.body.id}`, { active: false }, admin)).body.active).toBe(false);
    expect(await ativos()).not.toContain('Carla Souza');
    expect((await call('GET', `/staff/units/${CLINIC}/professionals`, undefined, recepcao)).body.data.find((p: any) => p.id === c.body.id).active).toBe(false);
  });

  let bookingId: string;
  it('vendas: Luciana reserva sem pagamento; as reservas dela contam nas vagas do bloco', async () => {
    const av = await call('GET', `/staff/availability?service_id=${HIALURONICO}&from=${TUE}&to=${TUE}`, undefined, luciana);
    expect(av.status).toBe(200);
    const slot = av.body.slots[0];
    expect(slot).toMatchObject({ period: 'manha', unit_left: 2, service_left: 3 });
    const body = (name: string, phone: string, discount?: object) => ({
      service_id: HIALURONICO,
      starts_at: slot.starts_at,
      customer: { name, phone_e164: phone, email: '' },
      discount,
      notes: 'fechou no Instagram, paga na clínica',
    });
    const r = await call('POST', '/staff/appointments', body('Paula Lima', '+5511966660001', { cents: 15000, reason: 'primeira visita' }), luciana, idem());
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'confirmed', payment_at_clinic: true, price_cents: 135000, booked_by: 'Luciana', customer_name: 'Paula Lima', payment_status: null, professional_id: null });
    bookingId = r.body.id;

    expect((await call('POST', '/staff/appointments', body('Joana', '+5511966660003'), recepcao, idem())).status).toBe(201); // recepção também reserva
    const site = await call('GET', `/clinics/${CLINIC}/availability?service_id=${HIALURONICO}&from=${TUE}&to=${TUE}`);
    expect(site.body.slots.map((s: any) => s.starts_at)).not.toContain(slot.starts_at); // 2 de 2: lotou
    const third = await call('POST', '/staff/appointments', body('Lara', '+5511966660004'), luciana, idem());
    expect(third.status).toBe(409);
  });

  it('recepção: agenda por blocos, check-in marca a chegada, conclusão e cancelamento', async () => {
    const ag = await call('GET', `/staff/agenda?from=${TUE}&to=${THU}`, undefined, recepcao);
    expect(ag.status).toBe(200);
    expect(ag.body.clinic).toMatchObject({ name: 'Radiance Penha', block_minutes: 15, unit_capacity_per_block: 2 });
    expect(ag.body.hours.length).toBe(18);
    expect(ag.body.data.find((a: any) => a.id === bookingId)).toMatchObject({ customer_phone: '+5511966660001', service_name: 'Ácido hialurônico · 1 ml', checked_in_at: null });

    expect((await call('POST', `/staff/appointments/${bookingId}/status`, { status: 'in_service' }, luciana)).status).toBe(403);
    const ci = await call('POST', `/staff/appointments/${bookingId}/status`, { status: 'in_service' }, recepcao);
    expect(ci.body.appointment.status).toBe('in_service');
    expect(ci.body.appointment.checked_in_at).not.toBeNull();
    expect((await call('POST', `/staff/appointments/${bookingId}/status`, { status: 'no_show' }, recepcao)).status).toBe(409);
    expect((await call('POST', `/staff/appointments/${bookingId}/status`, { status: 'completed' }, recepcao)).body.appointment.status).toBe('completed');

    const av = await call('GET', `/staff/availability?service_id=${HIALURONICO}&from=${THU}&to=${THU}`, undefined, recepcao);
    const b = await call('POST', '/staff/appointments', { service_id: HIALURONICO, starts_at: av.body.slots[0].starts_at, customer: { name: 'Rita', phone_e164: '+5511966660002' } }, recepcao, idem());
    expect((await call('GET', `/staff/availability?service_id=${HIALURONICO}&from=${THU}&to=${THU}`, undefined, recepcao)).body.slots[0].unit_left).toBe(1);
    const cancel = await call('POST', `/staff/appointments/${b.body.id}/status`, { status: 'canceled', reason: 'cliente pediu' }, recepcao);
    expect(cancel.body.appointment.status).toBe('canceled');
    expect(cancel.body.refund).toBeNull();
    expect((await call('GET', `/staff/availability?service_id=${HIALURONICO}&from=${THU}&to=${THU}`, undefined, recepcao)).body.slots[0].unit_left).toBe(2);
  });

  it('unidades: só o administrador cria, edita e arquiva; fechamento por gerente e administrador', async () => {
    const units = await call('GET', '/staff/units', undefined, recepcao);
    expect(units.body.data).toEqual([expect.objectContaining({ id: CLINIC, slug: 'penha', unit_capacity_per_block: 2, min_lead_minutes: 60, booking_horizon_days: 30 })]);
    expect(units.body.data[0].hours.length).toBe(18);

    const novo = { name: 'Radiance Tatuapé', slug: 'tatuape', whatsapp_e164: '+5511900001111', address: 'Rua Teste, 1', hours: [{ weekday: 1, period: 'manha', start: '09:00', end: '12:00' }] };
    expect((await call('POST', '/staff/units', novo, recepcao)).status).toBe(403);
    const c = await call('POST', '/staff/units', novo, admin);
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ slug: 'tatuape', unit_capacity_per_block: 2, hours: [{ weekday: 1, period: 'manha', start: '09:00', end: '12:00' }] });
    const repetida = await call('POST', '/staff/units', novo, admin); // mesmo endereço curto: ganha sufixo em vez de erro
    expect(repetida.body.slug).toBe('tatuape-2');
    expect((await call('DELETE', `/staff/units/${repetida.body.id}`, undefined, admin)).status).toBe(204);
    // uso interno: só o nome é obrigatório; endereço curto sai do nome e o WhatsApp aceita qualquer formato
    const simples = await call('POST', '/staff/units', { name: 'São Caetano', address: 'perto da estação' }, admin);
    expect(simples.status).toBe(201);
    expect(simples.body).toMatchObject({ name: 'São Caetano', slug: 'sao-caetano', whatsapp_e164: null, address: 'perto da estação' });
    const dup = await call('POST', '/staff/units', { name: 'São Caetano', whatsapp_e164: '(11) 91962-6530' }, admin);
    expect(dup.body).toMatchObject({ slug: 'sao-caetano-2', whatsapp_e164: '+5511919626530' });
    expect((await call('POST', '/staff/units', { name: 'X1', whatsapp_e164: '123' }, admin)).status).toBe(400);
    for (const x of [simples.body.id, dup.body.id]) expect((await call('DELETE', `/staff/units/${x}`, undefined, admin)).status).toBe(204);
    expect((await call('GET', '/units')).body.data.map((u: any) => u.slug)).toEqual(['penha', 'tatuape']);
    const e = await call('PATCH', `/staff/units/${c.body.id}`, { unit_capacity_per_block: 4, rt_name: 'Dra. Teste', rt_registry: 'CRBM 00.000' }, admin);
    expect(e.body).toMatchObject({ unit_capacity_per_block: 4, rt_name: 'Dra. Teste' });
    expect((await call('DELETE', `/staff/units/${c.body.id}`, undefined, admin)).status).toBe(204);
    expect((await call('GET', '/units')).body.data.map((u: any) => u.slug)).toEqual(['penha']);
    expect((await call('DELETE', `/staff/units/${CLINIC}`, undefined, admin)).status).toBe(409); // última unidade / reservas futuras

    // fechamento: recepção não; administrador sim, e o site para de vender a manhã
    const closeBody = { date: THU, period: 'manha', reason: 'treinamento da equipe' };
    expect((await call('POST', `/staff/units/${CLINIC}/closures`, closeBody, recepcao)).status).toBe(403);
    const cl = await call('POST', `/staff/units/${CLINIC}/closures`, closeBody, admin);
    expect(cl.status).toBe(201);
    expect(hm(cl.body.starts_at)).toBe('10:00');
    expect(hm(cl.body.ends_at)).toBe('13:00');
    const site = await call('GET', `/clinics/${CLINIC}/availability?service_id=${HIALURONICO}&from=${THU}&to=${THU}`);
    expect(site.body.slots.some((s: any) => s.period === 'manha')).toBe(false);
    expect((await call('GET', `/staff/agenda?from=${THU}&to=${THU}`, undefined, recepcao)).body.closures).toHaveLength(1);
    expect((await call('DELETE', `/staff/units/${CLINIC}/closures/${cl.body.id}`, undefined, admin)).status).toBe(204);
    expect((await call('GET', `/clinics/${CLINIC}/availability?service_id=${HIALURONICO}&from=${THU}&to=${THU}`)).body.slots[0].period).toBe('manha');
    expect((await call('POST', `/staff/units/${CLINIC}/closures`, { date: nextDay(7), period: 'manha', reason: 'domingo' }, admin)).status).toBe(400);
  });

  it('cada pessoa só vê a sua unidade; vendas só vê as reservas que fez', async () => {
    const santos = await call('POST', '/staff/units', { name: 'Radiance Santos', slug: 'santos', whatsapp_e164: '+5513900001111', hours: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, period: 'manha', start: '10:00', end: '12:45' })) }, admin);
    expect(santos.status).toBe(201);
    const S = santos.body.id;
    expect((await call('POST', '/staff/users', { name: 'Isa', email: 'isa@radiance.test', role: 'vendedor', password: 'isa-santos-1234', clinic_ids: [S] }, admin)).status).toBe(201);
    const isa = await login('isa@radiance.test', 'isa-santos-1234');

    const me = (await call('GET', '/staff/me', undefined, isa)).body;
    expect(me.clinics.map((c: any) => c.id)).toEqual([S]);
    expect(me).toMatchObject({ only_own_bookings: true, features: { financeiro: true } });
    expect((await call('GET', '/staff/units', undefined, isa)).body.data.map((u: any) => u.id)).toEqual([S]);
    expect((await call('GET', `/staff/agenda?from=${TUE}&to=${TUE}&clinic_id=${CLINIC}`, undefined, isa)).status).toBe(404); // Penha não é dela
    expect((await call('GET', `/staff/units/${CLINIC}/closures?from=${TUE}&to=${TUE}`, undefined, isa)).status).toBe(404);
    expect((await call('GET', `/staff/agenda?from=${TUE}&to=${TUE}`, undefined, isa)).body.clinic.id).toBe(S); // padrão = a unidade dela

    // Isa reserva em Santos (padrão); admin também reserva em Santos
    const svc = await call('POST', `/staff/services?clinic_id=${S}`, { name: 'Ácido hialurônico', category: 'injetaveis', duration_min: 30, price_cents: 29900, bookable_online: true }, admin);
    expect(svc.status).toBe(201);
    const slot = (await call('GET', `/staff/availability?service_id=${svc.body.id}&from=${TUE}&to=${TUE}`, undefined, isa)).body.slots[0].starts_at;
    const mine = await call('POST', '/staff/appointments', { service_id: svc.body.id, starts_at: slot, customer: { name: 'Bruna', phone_e164: '+5513966660001' } }, isa, idem());
    expect(mine.status).toBe(201);
    const other = await call('POST', `/staff/appointments?clinic_id=${S}`, { service_id: svc.body.id, starts_at: slot, customer: { name: 'Carla', phone_e164: '+5513966660002' } }, admin, idem());
    expect(other.status).toBe(201);
    expect((await call('GET', `/staff/agenda?from=${TUE}&to=${TUE}`, undefined, isa)).body.data.map((a: any) => a.customer_name)).toEqual(['Bruna']);
    expect((await call('GET', `/staff/agenda?from=${TUE}&to=${TUE}&clinic_id=${S}`, undefined, admin)).body.data).toHaveLength(2);

    // recepção da Penha não mexe em reserva de Santos
    expect((await call('POST', `/staff/appointments/${mine.body.id}/status`, { status: 'no_show' }, recepcao)).status).toBe(404);
    expect((await call('GET', `/staff/agenda?from=${TUE}&to=${TUE}&clinic_id=${S}`, undefined, recepcao)).status).toBe(404);

    // administrador muda as unidades de alguém; vendas não pode ficar sem unidade
    const isaId = (await call('GET', '/staff/users', undefined, admin)).body.data.find((u: any) => u.email === 'isa@radiance.test').id;
    expect((await call('PATCH', `/staff/users/${isaId}`, { clinic_ids: [] }, admin)).status).toBe(400);
    expect((await call('PATCH', `/staff/users/${isaId}`, { clinic_ids: [S, CLINIC] }, admin)).body.clinic_ids).toEqual([S, CLINIC]);
    expect((await call('GET', '/staff/me', undefined, isa)).body.clinics).toHaveLength(2); // vale na hora
  });

  it('administrador: desativa acesso na hora e não fica sem administrador', async () => {
    const users = (await call('GET', '/staff/users', undefined, admin)).body.data;
    const me = users.find((u: any) => u.role === 'admin');
    expect((await call('PATCH', `/staff/users/${me.id}`, { active: false }, admin)).status).toBe(409);
    const lu = users.find((u: any) => u.email === 'luciana@radiance.test');
    expect((await call('PATCH', `/staff/users/${lu.id}`, { active: false }, admin)).body.active).toBe(false);
    expect((await call('GET', '/staff/me', undefined, luciana)).status).toBe(401);
  });

  it('bloqueia depois de 5 senhas erradas', async () => {
    for (let i = 0; i < 5; i++) expect((await call('POST', '/staff/login', { email: 'recepcao@radiance.test', password: 'errada-' + i })).status).toBe(401);
    expect((await call('POST', '/staff/login', { email: 'recepcao@radiance.test', password: 'recepcao-123456' })).status).toBe(429);
  });

  it('troca de senha pela própria pessoa', async () => {
    expect((await call('POST', '/staff/me/password', { current_password: 'errada', new_password: 'nova-senha-123' }, admin)).status).toBe(401);
    expect((await call('POST', '/staff/me/password', { current_password: ADMIN_PW, new_password: 'nova-senha-123' }, admin)).status).toBe(200);
    expect(await login(ADMIN_EMAIL, 'nova-senha-123')).toBeTruthy();
  });
});
