import { Global, Injectable, Logger, Module } from '@nestjs/common';

/** Canal de mensagens (WhatsApp/SMS). O provedor real entra na F3. */
export interface MessagingProvider {
  readonly name: string;
  sendOtp(phoneE164: string, code: string, channel: 'whatsapp' | 'sms'): Promise<void>;
}

export const MESSAGING = Symbol('MESSAGING');

/**
 * Provedor simulado: não envia nada, só registra. Guarda o último código por
 * telefone para testes e para o modo de demonstração do staging.
 */
@Injectable()
export class FakeMessagingProvider implements MessagingProvider {
  readonly name = 'fake';
  private readonly log = new Logger('FakeMessaging');
  static readonly lastCode = new Map<string, string>();

  async sendOtp(phoneE164: string, code: string, channel: 'whatsapp' | 'sms') {
    FakeMessagingProvider.lastCode.set(phoneE164, code);
    this.log.log(`OTP simulado via ${channel} para ${phoneE164.slice(0, 5)}*****${phoneE164.slice(-2)}`);
  }
}

@Global()
@Module({
  providers: [{ provide: MESSAGING, useClass: FakeMessagingProvider }],
  exports: [MESSAGING],
})
export class MessagingModule {}
