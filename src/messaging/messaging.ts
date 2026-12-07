import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { SendWhatsAppMessageCommand, SocialMessagingClient } from '@aws-sdk/client-socialmessaging';

export type OtpChannel = 'whatsapp' | 'sms';

/** Canal de mensagens: WhatsApp (Meta) pela AWS. */
export interface MessagingProvider {
  readonly name: string;
  /** Envia o código e devolve o canal realmente usado. */
  sendOtp(phoneE164: string, code: string, preferred: OtpChannel): Promise<OtpChannel>;
}

export const MESSAGING = Symbol('MESSAGING');

const mask = (p: string) => `${p.slice(0, 5)}*****${p.slice(-2)}`;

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
export interface WhatsAppClient {
  send(cmd: SendWhatsAppMessageCommand): Promise<{ messageId?: string }>;
}

/** Corpo do modelo de autenticação da Meta: o código vai no texto e no botão "copiar código". */
export function otpTemplatePayload(to: string, code: string, template: string, lang: string) {
  return {
    messaging_product: 'whatsapp',
    to: to.replace('+', ''),
    type: 'template',
    template: {
      name: template,
      language: { code: lang },
      components: [
        { type: 'body', parameters: [{ type: 'text', text: code }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
      ],
    },
  };
}

/**
 * WhatsApp pela AWS End User Messaging Social: a conta do WhatsApp Business (WABA) fica
 * ligada à conta da AWS e a cobrança da Meta vem na fatura da AWS. Credencial pelo papel
 * da tarefa no ECS. O número é o WHATSAPP_PHONE_NUMBER_ID que o console mostra.
 */
@Injectable()
export class AwsWhatsAppProvider implements MessagingProvider {
  readonly name = 'aws_whatsapp';
  private readonly log = new Logger('AwsWhatsApp');

  // A conta do WhatsApp fica ligada numa região só (sa-east-1, a da produção); o staging em outra região chama essa.
  constructor(private readonly client: WhatsAppClient = new SocialMessagingClient(process.env.WHATSAPP_REGION ? { region: process.env.WHATSAPP_REGION } : {})) {
    if (!process.env.WHATSAPP_PHONE_NUMBER_ID) throw new Error('WHATSAPP_PHONE_NUMBER_ID não configurado');
  }

  async sendOtp(phoneE164: string, code: string) {
    const body = otpTemplatePayload(phoneE164, code, process.env.WHATSAPP_OTP_TEMPLATE || 'codigo_verificacao', process.env.WHATSAPP_TEMPLATE_LANG || 'pt_BR');
    const r = await this.client.send(
      new SendWhatsAppMessageCommand({
        originationPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
        metaApiVersion: process.env.META_API_VERSION || 'v20.0',
        message: new TextEncoder().encode(JSON.stringify(body)),
      }),
    );
    this.log.log(`Código enviado por WhatsApp para ${mask(phoneE164)} (${r.messageId ?? 'sem id'})`);
    return 'whatsapp' as const;
  }
}

export function messagingFromEnv(): MessagingProvider {
  const p = process.env.MESSAGING_PROVIDER || 'fake';
  if (p === 'aws_whatsapp') return new AwsWhatsAppProvider();
  if (p === 'fake') return new FakeMessagingProvider();
  throw new Error(`MESSAGING_PROVIDER desconhecido: ${p}`);
}

@Global()
@Module({
  providers: [{ provide: MESSAGING, useFactory: messagingFromEnv }],
  exports: [MESSAGING],
})
export class MessagingModule {}
