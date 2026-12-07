import { describe, expect, it, afterEach, beforeEach } from 'vitest';
import { AwsWhatsAppProvider, messagingFromEnv, FakeMessagingProvider, otpTemplatePayload } from '../src/messaging/messaging';

describe('Código pelo WhatsApp (AWS End User Messaging Social)', () => {
  beforeEach(() => { process.env.WHATSAPP_PHONE_NUMBER_ID = 'phone-number-id-abc'; });
  afterEach(() => { for (const k of ['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_OTP_TEMPLATE', 'WHATSAPP_TEMPLATE_LANG', 'META_API_VERSION', 'MESSAGING_PROVIDER']) delete process.env[k]; });

  it('manda o modelo de autenticação com o código no texto e no botão copiar', async () => {
    const sent: any[] = [];
    const p = new AwsWhatsAppProvider({ send: async (cmd: any) => { sent.push(cmd.input); return { messageId: 'w-1' }; } });
    expect(await p.sendOtp('+5511987654321', '123456', 'sms')).toBe('whatsapp');
    expect(sent[0]).toMatchObject({ originationPhoneNumberId: 'phone-number-id-abc', metaApiVersion: 'v20.0' });
    const body = JSON.parse(new TextDecoder().decode(sent[0].message));
    expect(body).toEqual(otpTemplatePayload('+5511987654321', '123456', 'codigo_verificacao', 'pt_BR'));
    expect(body).toMatchObject({ messaging_product: 'whatsapp', to: '5511987654321', type: 'template', template: { name: 'codigo_verificacao', language: { code: 'pt_BR' } } });
    expect(body.template.components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: '123456' }] },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '123456' }] },
    ]);
  });

  it('usa o modelo e a versão configurados', async () => {
    const sent: any[] = [];
    process.env.WHATSAPP_OTP_TEMPLATE = 'radiance_codigo';
    process.env.META_API_VERSION = 'v21.0';
    await new AwsWhatsAppProvider({ send: async (cmd: any) => { sent.push(cmd.input); return {}; } }).sendOtp('+5511987654321', '000111', 'whatsapp');
    expect(sent[0].metaApiVersion).toBe('v21.0');
    expect(JSON.parse(new TextDecoder().decode(sent[0].message)).template.name).toBe('radiance_codigo');
  });

  it('sem o número configurado, não sobe; provedor escolhido pelo ambiente', () => {
    expect(messagingFromEnv()).toBeInstanceOf(FakeMessagingProvider);
    process.env.MESSAGING_PROVIDER = 'aws_whatsapp';
    expect(messagingFromEnv()).toBeInstanceOf(AwsWhatsAppProvider);
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    expect(() => messagingFromEnv()).toThrow(/WHATSAPP_PHONE_NUMBER_ID/);
    process.env.MESSAGING_PROVIDER = 'aws_sms';
    expect(() => messagingFromEnv()).toThrow(/desconhecido/);
  });
});
