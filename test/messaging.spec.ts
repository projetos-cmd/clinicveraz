import { describe, expect, it, afterEach } from 'vitest';
import { AwsSmsProvider, messagingFromEnv, FakeMessagingProvider, otpText } from '../src/messaging/messaging';

describe('SMS do código (AWS End User Messaging)', () => {
  afterEach(() => { delete process.env.SMS_ORIGINATION; delete process.env.SMS_MAX_PRICE; delete process.env.MESSAGING_PROVIDER; delete process.env.BRAND_NAME; });

  it('manda SMS transacional com o texto curto da marca, sem link', async () => {
    const sent: any[] = [];
    process.env.SMS_MAX_PRICE = '0.10';
    const p = new AwsSmsProvider({ send: async (cmd: any) => { sent.push(cmd.input); return { MessageId: 'm-1' }; } });
    expect(await p.sendOtp('+5511987654321', '123456', 'whatsapp')).toBe('sms');
    expect(sent[0]).toMatchObject({ DestinationPhoneNumber: '+5511987654321', MessageType: 'TRANSACTIONAL', MaxPrice: '0.10', MessageBody: 'Radiance: seu codigo e 123456. Vale por 10 minutos. Nao compartilhe com ninguem.' });
    expect(sent[0].OriginationIdentity).toBeUndefined();
    expect(otpText('1')).not.toMatch(/https?:/);
    expect(sent[0].MessageBody.length).toBeLessThanOrEqual(160);
  });

  it('usa o remetente configurado e o nome da marca do ambiente', async () => {
    const sent: any[] = [];
    process.env.SMS_ORIGINATION = 'Radiance';
    process.env.BRAND_NAME = 'Outra';
    await new AwsSmsProvider({ send: async (cmd: any) => { sent.push(cmd.input); return {}; } }).sendOtp('+5511987654321', '000111', 'sms');
    expect(sent[0]).toMatchObject({ OriginationIdentity: 'Radiance' });
    expect(sent[0].MessageBody.startsWith('Outra:')).toBe(true);
  });

  it('escolhe o provedor pelo ambiente; desconhecido falha ao subir', () => {
    expect(messagingFromEnv()).toBeInstanceOf(FakeMessagingProvider);
    process.env.MESSAGING_PROVIDER = 'aws_sms';
    expect(messagingFromEnv()).toBeInstanceOf(AwsSmsProvider);
    process.env.MESSAGING_PROVIDER = 'pombo';
    expect(() => messagingFromEnv()).toThrow(/desconhecido/);
  });
});
