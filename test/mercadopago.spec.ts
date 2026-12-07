import { describe, expect, it } from 'vitest';
import { isoDurationUntil, mapOrderStatus, MercadoPagoProvider } from '../src/payments/mercadopago';

type Call = { url: string; init: RequestInit };

function fakeHttp(responses: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = [];
  const http = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift() ?? { status: 500, body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { http, calls };
}

const ORDER_PIX = {
  id: 'ORD01TESTE',
  status: 'action_required',
  status_detail: 'waiting_transfer',
  transactions: {
    payments: [
      {
        id: 'PAY01TESTE',
        status: 'action_required',
        payment_method: { id: 'pix', type: 'bank_transfer', qr_code: '00020126580014br.gov.bcb.pix', qr_code_base64: 'iVBORw0KGgo=', ticket_url: 'https://mp/ticket' },
      },
    ],
  },
};

const input = {
  amountCents: 150000,
  method: 'pix' as const,
  expiresAt: new Date(Date.now() + 30 * 60_000),
  description: 'Agendamento Radiance Penha',
  idempotencyKey: 'pay-123',
  payer: { name: 'Mariana Souza', phoneE164: '+5511987654321', email: 'mariana@example.com' },
  externalReference: 'pay-123',
};

describe('MercadoPagoProvider (API de Orders)', () => {
  it('cria order Pix no formato documentado', async () => {
    const { http, calls } = fakeHttp([{ status: 201, body: ORDER_PIX }]);
    const mp = new MercadoPagoProvider('APP_USR-token', http, 'https://mp.test');
    const charge = await mp.createCharge(input);

    expect(calls[0].url).toBe('https://mp.test/v1/orders');
    expect(calls[0].init.method).toBe('POST');
    const h = calls[0].init.headers as Record<string, string>;
    expect(h.Authorization).toBe('Bearer APP_USR-token');
    expect(h['X-Idempotency-Key']).toBe('pay-123');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({
      type: 'online',
      processing_mode: 'automatic',
      total_amount: '1500.00',
      external_reference: 'pay-123',
      transactions: { payments: [{ amount: '1500.00', payment_method: { id: 'pix', type: 'bank_transfer' } }] },
      payer: { email: 'mariana@example.com' },
    });
    expect(body.transactions.payments[0].expiration_time).toMatch(/^PT(30|31)M$/);
    expect(body.expiration_time).toBeUndefined(); // no nível da order só vale em modo manual

    expect(charge).toEqual({
      providerRef: 'ORD01TESTE',
      status: 'pending',
      pixQrCode: '00020126580014br.gov.bcb.pix',
      pixQrBase64: 'iVBORw0KGgo=',
      checkoutUrl: 'https://mp/ticket',
    });
  });

  it('recusa cartão no servidor e Pix sem e-mail', async () => {
    const mp = new MercadoPagoProvider('t', fakeHttp([]).http);
    await expect(mp.createCharge({ ...input, method: 'credit_card' })).rejects.toThrow(/formulário seguro/);
    await expect(mp.createCharge({ ...input, payer: { ...input.payer, email: null } })).rejects.toThrow(/e-mail/);
  });

  it('expiração do Pix nunca abaixo de 30 minutos', () => {
    const now = Date.now();
    expect(isoDurationUntil(new Date(now + 10 * 60_000), now)).toBe('PT30M');
    expect(isoDurationUntil(new Date(now + 45 * 60_000), now)).toBe('PT45M');
  });

  it('traduz status da order', () => {
    expect(mapOrderStatus('created', 'created')).toBe('pending');
    expect(mapOrderStatus('action_required', 'waiting_transfer')).toBe('pending');
    expect(mapOrderStatus('processing', 'in_process')).toBe('pending');
    expect(mapOrderStatus('processed', 'accredited')).toBe('approved');
    expect(mapOrderStatus('processed', 'partially_refunded')).toBe('approved');
    expect(mapOrderStatus('processed', 'refunded')).toBe('refunded');
    expect(mapOrderStatus('refunded', 'refunded')).toBe('refunded');
    expect(mapOrderStatus('canceled', 'expired')).toBe('expired');
    expect(mapOrderStatus('failed', 'failed')).toBe('rejected');
  });

  it('estorno total com corpo vazio e chave de idempotência', async () => {
    const { http, calls } = fakeHttp([
      { status: 200, body: { id: 'ORD01TESTE', status: 'refunded', status_detail: 'refunded', transactions: { refunds: [{ id: 'REF01', status: 'processed' }] } } },
    ]);
    const r = await new MercadoPagoProvider('t', http, 'https://mp.test').refund('ORD01TESTE');
    expect(calls[0].url).toBe('https://mp.test/v1/orders/ORD01TESTE/refund');
    expect(calls[0].init.body).toBeUndefined();
    expect((calls[0].init.headers as Record<string, string>)['X-Idempotency-Key']).toBe('refund:ORD01TESTE');
    expect(r).toEqual({ providerRef: 'REF01', status: 'approved' });
  });

  it('estorno parcial: busca a transação de pagamento e manda só o valor', async () => {
    const { http, calls } = fakeHttp([
      { status: 200, body: { id: 'ORD01TESTE', status: 'processed', transactions: { payments: [{ id: 'PAY01', amount: '470.00' }] } } },
      { status: 201, body: { id: 'ORD01TESTE', status: 'processed', status_detail: 'partially_refunded', transactions: { refunds: [{ id: 'REF02', amount: '200.00', status: 'processed' }] } } },
    ]);
    const r = await new MercadoPagoProvider('t', http, 'https://mp.test').refund('ORD01TESTE', 20000, { partial: true, key: 'refund:item:1' });
    expect(calls[0].url).toBe('https://mp.test/v1/orders/ORD01TESTE');
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ transactions: [{ id: 'PAY01', amount: '200.00' }] });
    expect((calls[1].init.headers as Record<string, string>)['X-Idempotency-Key']).toBe('refund:item:1');
    expect(r).toEqual({ providerRef: 'REF02', status: 'approved' });
  });

  it('consulta status e não quebra se o cancelamento for recusado', async () => {
    const { http, calls } = fakeHttp([
      { status: 200, body: { id: 'ORD01TESTE', status: 'processed', status_detail: 'accredited' } },
      { status: 409, body: { errors: [{ code: 'order_already_processed' }] } },
    ]);
    const mp = new MercadoPagoProvider('t', http, 'https://mp.test');
    expect(await mp.getStatus('ORD01TESTE')).toBe('approved');
    await expect(mp.cancelCharge('ORD01TESTE')).resolves.toBeUndefined();
    expect(calls[1].url).toBe('https://mp.test/v1/orders/ORD01TESTE/cancel');
  });
});
