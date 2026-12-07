import { Body, Controller, Headers, HttpCode, HttpStatus, Inject, Logger, Module, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { randomInt } from 'crypto';
import { z } from 'zod';
import { hmacHex, issueCustomerToken } from '../common/auth';
import { badRequest, notFound, ProblemException } from '../common/problem';
import { Db } from '../db/db.module';
import { FakeMessagingProvider, MESSAGING, MessagingProvider } from '../messaging/messaging';

const PHONE = z.string().regex(/^\+[1-9][0-9]{7,14}$/, 'telefone no formato +5511999990000');
const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const PURPOSES = ['service', 'marketing_whatsapp', 'marketing_email', 'marketing_sms', 'group_sharing'] as const;

const LeadInput = z.object({
  name: z.string().trim().min(2).max(120),
  phone_e164: PHONE,
  email: z.string().email().optional(),
  service_id: UUID.optional(),
  consents: z.array(z.enum(PURPOSES)).refine((c) => c.includes('service'), 'o consentimento "service" é obrigatório'),
  terms_version: z.string().min(1).max(40),
  utm: z.record(z.string(), z.string()).optional(),
});

// Só celular brasileiro: evita custo de mensagem para números estrangeiros ou fixos (fraude de envio em massa).
const CELULAR_BR = z.string().regex(/^\+55[1-9][0-9]9[0-9]{8}$/, 'celular brasileiro com DDD, no formato +5511999990000');
const OtpSend = z.object({ phone_e164: CELULAR_BR, channel: z.enum(['whatsapp', 'sms']).default('whatsapp') });
const OtpVerify = z.object({ phone_e164: PHONE, code: z.string().regex(/^[0-9]{6}$/) });

const OTP_TTL_MIN = 10;
const OTP_MAX_SENDS_PER_HOUR = 5;
const OTP_MAX_ATTEMPTS = 5;

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) throw badRequest(r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

/** Modo demonstração: devolve o código na resposta (só fora de produção e com mensageria simulada). */
const demoMode = () => process.env.APP_ENV !== 'production' && process.env.OTP_DEMO === 'true';

@Controller()
export class IdentityController {
  private readonly log = new Logger('Identity');
  constructor(
    private readonly db: Db,
    @Inject(MESSAGING) private readonly messaging: MessagingProvider,
  ) {}

  @Post('clinics/:clinicId/leads')
  @HttpCode(HttpStatus.CREATED)
  async createLead(
    @Param('clinicId', ParseUUIDPipe) clinicId: string,
    @Body() body: unknown,
    @Headers('user-agent') ua?: string,
  ) {
    const input = parse(LeadInput, body);
    return this.db.tx(async (c) => {
      const clinic = (await c.query<{ organization_id: string }>('SELECT organization_id FROM clinic WHERE id = $1', [clinicId])).rows[0];
      if (!clinic) throw notFound('Clínica não encontrada');

      const customer = (
        await c.query<{ id: string }>(
          `INSERT INTO customer (organization_id, name, phone_e164, email, utm)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (organization_id, phone_e164)
           DO UPDATE SET name = EXCLUDED.name, email = COALESCE(EXCLUDED.email, customer.email), updated_at = now()
           RETURNING id`,
          [clinic.organization_id, input.name, input.phone_e164, input.email ?? null, input.utm ?? null],
        )
      ).rows[0];

      for (const purpose of new Set(input.consents)) {
        await c.query(
          `INSERT INTO consent (customer_id, purpose, terms_version, evidence)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (customer_id, purpose) WHERE revoked_at IS NULL DO NOTHING`,
          [customer.id, purpose, input.terms_version, { channel: 'api', user_agent: ua ?? null }],
        );
      }

      const lead = (
        await c.query<{ id: string; stage: string }>(
          `INSERT INTO lead (clinic_id, customer_id, phone_e164, name, service_id, utm)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, stage`,
          [clinicId, customer.id, input.phone_e164, input.name, input.service_id ?? null, input.utm ?? null],
        )
      ).rows[0];

      await c.query(
        `INSERT INTO domain_event (clinic_id, type, aggregate_type, aggregate_id, data)
         VALUES ($1, 'lead.captured', 'lead', $2, $3)`,
        [clinicId, lead.id, { has_marketing_consent: input.consents.some((p) => p.startsWith('marketing_')) }],
      );
      return { id: lead.id, stage: lead.stage };
    });
  }

  @Post('otp')
  @HttpCode(HttpStatus.ACCEPTED)
  async sendOtp(@Body() body: unknown) {
    const input = parse(OtpSend, body);
    const recent = await this.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM otp_code WHERE phone_e164 = $1 AND created_at > now() - interval '1 hour'`,
      [input.phone_e164],
    );
    if (Number(recent[0].n) >= OTP_MAX_SENDS_PER_HOUR) {
      throw new ProblemException(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited', 'Muitos códigos pedidos. Tente de novo em 1 hora.');
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.db.query(
      `INSERT INTO otp_code (phone_e164, code_hash, channel, expires_at) VALUES ($1, $2, $3, now() + ($4 || ' minutes')::interval)`,
      [input.phone_e164, hmacHex(`${input.phone_e164}:${code}`), input.channel, OTP_TTL_MIN],
    );
    let channel: string;
    try {
      channel = await this.messaging.sendOtp(input.phone_e164, code, input.channel);
    } catch (e) {
      // Não deixa um código que nunca chegou contando no limite por hora.
      await this.db.query(`DELETE FROM otp_code WHERE phone_e164 = $1 AND code_hash = $2`, [input.phone_e164, hmacHex(`${input.phone_e164}:${code}`)]);
      this.log.error(`Falha ao enviar código: ${(e as Error).message}`);
      throw new ProblemException(HttpStatus.BAD_GATEWAY, 'otp_send_failed', 'Não conseguimos enviar o código agora. Tente de novo em instantes.');
    }
    const demo = demoMode() && this.messaging instanceof FakeMessagingProvider;
    return demo ? { sent: true, channel, demo_code: code } : { sent: true, channel };
  }

  @Post('otp/verify')
  @HttpCode(HttpStatus.OK)
  async verifyOtp(@Body() body: unknown) {
    const input = parse(OtpVerify, body);
    const invalid = () => new ProblemException(HttpStatus.UNAUTHORIZED, 'otp_invalid', 'Código inválido ou expirado');

    const row = (
      await this.db.query<{ id: string; code_hash: string; attempts: number }>(
        `SELECT id, code_hash, attempts FROM otp_code
          WHERE phone_e164 = $1 AND consumed_at IS NULL AND expires_at > now()
          ORDER BY created_at DESC LIMIT 1`,
        [input.phone_e164],
      )
    )[0];
    if (!row || row.attempts >= OTP_MAX_ATTEMPTS) throw invalid();

    if (row.code_hash !== hmacHex(`${input.phone_e164}:${input.code}`)) {
      await this.db.query('UPDATE otp_code SET attempts = attempts + 1 WHERE id = $1', [row.id]);
      throw invalid();
    }

    const customer = (
      await this.db.query<{ id: string }>(
        `UPDATE customer SET phone_verified_at = now(), updated_at = now()
          WHERE id = (SELECT id FROM customer WHERE phone_e164 = $1 AND anonymized_at IS NULL ORDER BY updated_at DESC LIMIT 1)
          RETURNING id`,
        [input.phone_e164],
      )
    )[0];
    if (!customer) throw new ProblemException(HttpStatus.UNPROCESSABLE_ENTITY, 'invalid_request', 'Telefone sem cadastro: envie seus dados antes do código');

    await this.db.query('UPDATE otp_code SET consumed_at = now() WHERE id = $1', [row.id]);
    const { token, expiresIn } = issueCustomerToken(customer.id, input.phone_e164);
    return { access_token: token, expires_in: expiresIn, customer_id: customer.id };
  }
}

@Module({ controllers: [IdentityController] })
export class IdentityModule {}
