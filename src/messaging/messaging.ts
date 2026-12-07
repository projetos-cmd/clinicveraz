import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { PinpointSMSVoiceV2Client, SendTextMessageCommand } from '@aws-sdk/client-pinpoint-sms-voice-v2';

export type OtpChannel = 'whatsapp' | 'sms';

/** Canal de mensagens. Hoje: SMS pela AWS. WhatsApp (Meta) entra depois, atrás desta mesma interface. */
export interface MessagingProvider {
  readonly name: string;
  /** Envia o código e devolve o canal realmente usado. */
  sendOtp(phoneE164: string, code: string, preferred: OtpChannel): Promise<OtpChannel>;
}

export const MESSAGING = Symbol('MESSAGING');

const mask = (p: string) => `${p.slice(0, 5)}*****${p.slice(-2)}`;
const brand = () => process.env.BRAND_NAME || 'Radiance';

/** Texto curto, sem acento problemático e sem link: cabe em um SMS e não parece golpe. */
export const otpText = (code: string) => `${brand()}: seu codigo e ${code}. Vale por 10 minutos. Nao compartilhe com ninguem.`;

/**
 * Provedor simulado: não envia nada, só registra. Guarda o último código por
 * telefone para testes e para o modo de demonstração do staging.
 */
@Injectable()
export class FakeMessagingProvider implements MessagingProvider {
  readonly name = 'fake';
  private readonly log = new Logger('FakeMessaging');
  static readonly lastCode = new Map<string, string>();

  async sendOtp(phoneE164: string, code: string, preferred: OtpChannel) {
    FakeMessagingProvider.lastCode.set(phoneE164, code);
    this.log.log(`OTP simulado via ${preferred} para ${mask(phoneE164)}`);
    return preferred;
  }
}

/** Interface mínima do cliente da AWS, para trocar por um dublê nos testes. */
export interface SmsClient {
  send(cmd: SendTextMessageCommand): Promise<{ MessageId?: string }>;
}

/**
 * SMS pela AWS End User Messaging (sms-voice v2). Mensagem transacional, com
 * remetente opcional (SMS_ORIGINATION) e teto de preço por mensagem (SMS_MAX_PRICE, em USD).
 * Credenciais vêm do papel da tarefa no ECS; nenhuma chave no código.
 */
@Injectable()
export class AwsSmsProvider implements MessagingProvider {
  readonly name = 'aws_sms';
  private readonly log = new Logger('AwsSms');

  constructor(private readonly client: SmsClient = new PinpointSMSVoiceV2Client({})) {}

  async sendOtp(phoneE164: string, code: string) {
    const r = await this.client.send(
      new SendTextMessageCommand({
        DestinationPhoneNumber: phoneE164,
        MessageBody: otpText(code),
        MessageType: 'TRANSACTIONAL',
        ...(process.env.SMS_ORIGINATION ? { OriginationIdentity: process.env.SMS_ORIGINATION } : {}),
        ...(process.env.SMS_MAX_PRICE ? { MaxPrice: process.env.SMS_MAX_PRICE } : {}),
        Context: { purpose: 'otp' },
      }),
    );
    this.log.log(`SMS de código enviado para ${mask(phoneE164)} (${r.MessageId ?? 'sem id'})`);
    return 'sms' as const;
  }
}

export function messagingFromEnv(): MessagingProvider {
  const p = process.env.MESSAGING_PROVIDER || 'fake';
  if (p === 'aws_sms') return new AwsSmsProvider();
  if (p === 'fake') return new FakeMessagingProvider();
  throw new Error(`MESSAGING_PROVIDER desconhecido: ${p}`);
}

@Global()
@Module({
  providers: [{ provide: MESSAGING, useFactory: messagingFromEnv }],
  exports: [MESSAGING],
})
export class MessagingModule {}
