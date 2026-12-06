/**
 * F1 ponta a ponta: cadastro → código → reserva provisória → pagamento → confirmação,
 * mais expiração, cancelamento com estorno e pagamento atrasado.
 * Requer `npm run build` antes. Datas reais próximas (terça que vem), dentro do alcance da agenda.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { at as atDay, hm, nextDay } from './dates';

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp';
const DB_NAME = 'agendamento_e2e_booking';
const DB_URL = ADMIN_URL.replace('/postgres?', `/${DB_NAME}?`);

const CLINIC = '22222222-2222-2222-2222-222222222222';
const SERVICE = '55555555-5555-5555-5555-555555555555';
const DAY = nextDay(2); // terça: unidade abre 10h–20h, blocos de 15 min, 2 vagas por bloco
const at = (hhmm: string) => atDay(DAY, hhmm);
const FAR = '2100-01-01T00:00:00Z'; // "agora" para forçar expiração das reservas provisórias

let app: { close(): Promise<void>; getHttpServer(): any; listen(p: number): Promise<unknown> };
let base: string;

async function sql(url: string, text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(text, params);
  } finally {
    await c.end();
  }
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function signUp(name: string, phone: string): Promise<{ token: string; leadId: string }> {
  const lead = await call('POST', `/clinics/${CLINIC}/leads`, {
    name,
    phone_e164: phone,
    service_id: SERVICE,
    consents: ['service', 'marketing_whatsapp'],
    terms_version: '2026-12-v1',
  });
  expect(lead.status).toBe(201);
  const otp = await call('POST', '/otp', { phone_e164: phone });
  expect(otp.status).toBe(202);
  const v = await call('POST', '/otp/verify', { phone_e164: phone, code: otp.body.demo_code });
  expect(v.status).toBe(200);
  return { token: v.body.access_token, leadId: lead.body.id };
}

const auth = (token: string, key?: string) => ({ authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) });
const hold = (token: string, starts: string, key: string, extra: object = {}) =>
  call('POST', '/appointments', { clinic_id: CLINIC, service_id: SERVICE, starts_at: starts, cancel_policy_version: 1, ...extra }, auth(token, key));
const freeStarts = async () =>
  (await call('GET', `/clinics/${CLINIC}/availability?service_id=${SERVICE}&from=${DAY}&to=${DAY}`)).body.slots.map((s: any) => hm(s.starts_at));

beforeAll(async () => {
  await sql(ADMIN_URL, `DROP DATABASE IF EXISTS ${DB_NAME}`);
  await sql(ADMIN_URL, `CREATE DATABASE ${DB_NAME}`);
  Object.assign(process.env, { DATABASE_URL: DB_URL, MIN_LEAD_MINUTES: '0', OTP_DEMO: 'true', APP_ENV: 'test', HOLD_EXPIRER: 'off' });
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

describe('F1 — identificação', () => {
  it('lead exige o consentimento de serviço', async () => {
    const r = await call('POST', `/clinics/${CLINIC}/leads`, { name: 'Sem Termo', phone_e164: '+5511900000009', consents: ['marketing_whatsapp'], terms_version: 'v1' });
    expect(r.status).toBe(400);
  });

  it('código errado é recusado e não emite token', async () => {
    await call('POST', `/clinics/${CLINIC}/leads`, { name: 'Ana Teste', phone_e164: '+5511900000010', consents: ['service'], terms_version: 'v1' });
    await call('POST', '/otp', { phone_e164: '+5511900000010' });
    const r = await call('POST', '/otp/verify', { phone_e164: '+5511900000010', code: '000000' });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('otp_invalid');
  });

  it('limita pedidos de código por hora', async () => {
    const phone = '+5511900000011';
    for (let i = 0; i < 5; i++) expect((await call('POST', '/otp', { phone_e164: phone })).status).toBe(202);
    const r = await call('POST', '/otp', { phone_e164: phone });
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('rate_limited');
  });
});

describe('F1 — reserva', () => {
  let mari: { token: string; leadId: string };
  let bia: { token: string; leadId: string };
  let carla: { token: string; leadId: string };

  beforeAll(async () => {
    mari = await signUp('Mariana Souza', '+5511987654321');
    bia = await signUp('Beatriz Alves', '+5511912345678');
    carla = await signUp('Carla Dias', '+5511923456789');
  });

  it('sem token ou sem Idempotency-Key, recusa', async () => {
    expect((await call('POST', '/appointments', {})).status).toBe(401);
    const r = await call('POST', '/appointments', { clinic_id: CLINIC, service_id: SERVICE, starts_at: at('10:00') }, auth(mari.token));
    expect(r.status).toBe(400);
  });

  let apptId: string;
  let paymentId: string;

  it('cria reserva provisória com Pix do valor integral e segura o horário', async () => {
    const r = await hold(mari.token, at('10:00'), 'mari-10h-0001', { lead_id: mari.leadId });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'hold', price_cents: 150000, deposit_cents: 150000, anamnesis_pending: true });
    expect(r.body.payment).toMatchObject({ kind: 'full', method: 'pix', amount_cents: 150000, status: 'pending' });
    expect(r.body.payment.pix.qr_code).toContain('PIX-SIMULADO');
    const ttl = Date.parse(r.body.hold_expires_at) - Date.now();
    expect(ttl).toBeGreaterThan(29 * 60_000);
    expect(ttl).toBeLessThanOrEqual(30 * 60_000 + 5_000);
    apptId = r.body.id;
    paymentId = r.body.payment.id;

    // Ocupa só o bloco de chegada: o bloco ainda tem 1 das 2 vagas, e o seguinte segue livre.
    const free = await freeStarts();
    expect(free).toContain('10:00');
    expect(free).toContain('10:15');
    expect(free[0]).toBe('10:00');
  });

  it('repetir a mesma Idempotency-Key devolve a mesma reserva', async () => {
    const r = await hold(mari.token, at('10:00'), 'mari-10h-0001');
    expect(r.status).toBe(201);
    expect(r.body.id).toBe(apptId);
  });

  let biaId: string;
  it('o bloco aceita até o limite da unidade (2); a terceira recebe 409 com sugestões', async () => {
    const b = await hold(bia.token, at('10:00'), 'bia-10h-0001');
    expect(b.status).toBe(201);
    biaId = b.body.id;
    expect(await freeStarts()).not.toContain('10:00');
    const r = await hold(carla.token, at('10:00'), 'carla-10h-0001');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('slot_taken');
    expect(r.body.suggestions.map((s: any) => hm(s.starts_at))).toEqual(['10:15', '10:30', '10:45']);
  });

  it('horário fora do funcionamento, quebrado ou fechado é recusado', async () => {
    expect((await hold(carla.token, at('09:00'), 'carla-09h')).status).toBe(409); // abre às 10h
    expect((await hold(carla.token, at('10:05'), 'carla-1005')).status).toBe(409); // fora do bloco de 15 min
    expect((await hold(carla.token, at('20:00'), 'carla-20h')).status).toBe(409); // último bloco é 19h45
    expect((await hold(carla.token, atDay(nextDay(7), '10:00'), 'carla-dom')).status).toBe(409); // domingo fechado
  });

  it('uma cliente não enxerga a reserva da outra', async () => {
    expect((await call('GET', `/appointments/${apptId}`, undefined, auth(bia.token))).status).toBe(404);
  });

  it('pagamento aprovado confirma a reserva, de forma idempotente', async () => {
    const r = await call('POST', `/dev/payments/${paymentId}/simulate`, { status: 'approved' });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('confirmed');
    expect(r.body.payment.status).toBe('approved');
    const again = await call('POST', `/dev/payments/${paymentId}/simulate`, { status: 'approved' });
    expect(again.body.status).toBe('confirmed');
    const lead = await sql(DB_URL, 'SELECT stage FROM lead WHERE id = $1', [mari.leadId]);
    expect(lead.rows[0].stage).toBe('converted');
  });

  it('reserva paga: a cliente não cancela pelo site, é encaminhada ao WhatsApp', async () => {
    const r = await call('POST', `/appointments/${apptId}/cancel`, { reason: 'imprevisto' }, auth(mari.token, 'cancel-0001'));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'cancel_via_whatsapp', whatsapp_e164: '+5511919626530' });
    expect(await freeStarts()).not.toContain('10:00');
  });

  it('a equipe cancela pelo painel: devolve o valor inteiro e libera o horário', async () => {
    const { hashPassword } = require('../dist/staff/staff-auth');
    const org = (await sql(DB_URL, 'SELECT organization_id FROM clinic WHERE id = $1', [CLINIC])).rows[0].organization_id;
    await sql(DB_URL, `INSERT INTO staff_user (organization_id, name, email, role, password_hash) VALUES ($1, 'Recepção', 'recepcao@booking.test', 'recepcao', $2)`, [
      org,
      await hashPassword('recepcao-123456'),
    ]);
    const token = (await call('POST', '/staff/login', { email: 'recepcao@booking.test', password: 'recepcao-123456' })).body.access_token;
    const r = await call('POST', `/staff/appointments/${apptId}/status`, { status: 'canceled', reason: 'cliente pediu no WhatsApp' }, { authorization: `Bearer ${token}` });
    expect(r.status).toBe(200);
    expect(r.body.appointment.status).toBe('canceled');
    expect(r.body.refund).toMatchObject({ amount_cents: 150000, status: 'approved', reason: 'clinic_cancel' });
    expect(await freeStarts()).toContain('10:00');
    // a reserva provisória da Bia no mesmo bloco não é afetada
    expect((await call('GET', `/appointments/${biaId}`, undefined, auth(bia.token))).body.status).toBe('hold');
  });

  it('reserva sem a política de cancelamento aceita, ou com versão antiga, é recusada', async () => {
    const sem = await call('POST', '/appointments', { clinic_id: CLINIC, service_id: SERVICE, starts_at: at('10:30') }, auth(bia.token, 'bia-sem-politica'));
    expect(sem.status).toBe(400);
    const velha = await hold(bia.token, at('10:30'), 'bia-politica-velha', { cancel_policy_version: 99 });
    expect(velha.status).toBe(422);
    expect(velha.body.code).toBe('cancel_policy_outdated');
  });

  it('desistir antes de pagar continua possível e libera o horário', async () => {
    const r = await hold(bia.token, at('10:30'), 'bia-desiste-0001');
    expect(r.status).toBe(201);
    const c = await call('POST', `/appointments/${r.body.id}/cancel`, {}, auth(bia.token, 'bia-desiste-0002'));
    expect(c.status).toBe(200);
    expect(c.body.appointment.status).toBe('canceled');
    expect(c.body.refund).toBeNull();
  });

  it('reserva não paga expira e libera o horário', async () => {
    const r = await hold(bia.token, at('11:00'), 'bia-11h-0001');
    expect(r.status).toBe(201);
    const r2 = await hold(carla.token, at('11:00'), 'carla-11h-0001');
    expect(r2.status).toBe(201);
    expect(await freeStarts()).not.toContain('11:00');
    const exp = await call('POST', `/dev/expire-holds?now=${encodeURIComponent(FAR)}`);
    expect(exp.body.expired).toBe(3); // as duas das 11h e a da Bia das 10h
    const v = await call('GET', `/appointments/${r.body.id}`, undefined, auth(bia.token));
    expect(v.body.status).toBe('expired');
    expect(v.body.payment.status).toBe('expired');
    expect(await freeStarts()).toContain('11:00');
  });

  it('pagamento atrasado recupera a vaga se o bloco ainda tiver', async () => {
    const r = await hold(mari.token, at('12:00'), 'mari-12h-0001');
    await call('POST', `/dev/expire-holds?now=${encodeURIComponent(FAR)}`);
    const pay = await call('POST', `/dev/payments/${r.body.payment.id}/simulate`, { status: 'approved' });
    expect(pay.body.status).toBe('confirmed');
  });

  it('pagamento atrasado é estornado se o bloco lotou', async () => {
    const late = await hold(mari.token, at('12:30'), 'mari-1230-0001');
    await call('POST', `/dev/expire-holds?now=${encodeURIComponent(FAR)}`);
    expect((await hold(bia.token, at('12:30'), 'bia-1230-0002')).status).toBe(201);
    const other = await hold(carla.token, at('12:30'), 'carla-1230-0002');
    expect(other.status).toBe(201);
    const pay = await call('POST', `/dev/payments/${late.body.payment.id}/simulate`, { status: 'approved' });
    expect(pay.body.status).toBe('expired');
    expect(pay.body.payment.status).toBe('refunded');
    const refund = await sql(DB_URL, 'SELECT reason, amount_cents FROM refund WHERE payment_id = $1', [late.body.payment.id]);
    expect(refund.rows[0]).toEqual({ reason: 'late_payment', amount_cents: 150000 });
  });

  it('cada passo gerou evento de domínio sem nome de procedimento', async () => {
    const ev = await sql(DB_URL, `SELECT type, data::text AS data FROM domain_event`);
    const types = new Set(ev.rows.map((e: any) => e.type));
    for (const t of ['lead.captured', 'appointment.held', 'payment.succeeded', 'appointment.confirmed', 'appointment.canceled', 'payment.refunded', 'appointment.hold_expired', 'slot.released']) {
      expect(types).toContain(t);
    }
    expect(ev.rows.some((e: any) => /hialur/i.test(e.data))).toBe(false);
  });
});
