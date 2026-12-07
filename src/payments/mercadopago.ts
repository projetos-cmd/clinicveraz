/**
 * Adapter do Mercado Pago — Checkout Transparente, API de Orders.
 *
 * - Criar: POST /v1/orders (type online, processing_mode automatic), Pix com
 *   expiration_time ISO 8601 no pagamento (mínimo 30 min, máximo 30 dias).
 * - Consultar: GET /v1/orders/{id}
 * - Estornar: POST /v1/orders/{id}/refund com corpo vazio (estorno total)
 * - Cancelar não pago: POST /v1/orders/{id}/cancel
 * Todas as escritas levam X-Idempotency-Key.
 */
import { Logger } from '@nestjs/common';
import { Charge, ChargeStatus, CreateChargeInput, PaymentProvider } from './payments';

export const MP_API = 'https://api.mercadopago.com';
export const PIX_MIN_EXPIRATION_MIN = 30;

const money = (cents: number) => (cents / 100).toFixed(2);

/** Duração ISO 8601 a partir de agora até `expiresAt`, respeitando o mínimo do Pix. */
export function isoDurationUntil(expiresAt: Date, now = Date.now()): string {
  const minutes = Math.max(PIX_MIN_EXPIRATION_MIN, Math.ceil((expiresAt.getTime() - now) / 60_000));
  return `PT${minutes}M`;
}

/** Status da order (e detalhe) → status interno. */
export function mapOrderStatus(status?: string, detail?: string): ChargeStatus {
  switch (status) {
    case 'processed':
      return detail === 'refunded' ? 'refunded' : 'approved'; // accredited | partially_refunded
    case 'refunded':
      return 'refunded';
    case 'canceled':
    case 'expired':
      return 'expired';
    case 'failed':
      return 'rejected';
    default:
      return 'pending'; // created | processing | action_required
  }
}

export class MercadoPagoApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`Mercado Pago respondeu ${status}`);
  }
}

export class MercadoPagoProvider implements PaymentProvider {
  readonly name = 'mercadopago';
  readonly requiresPayerEmail = true;
  // Cartão exige token gerado no navegador (formulário seguro do MP): entra com o site (F2).
  readonly serverSideMethods = ['pix'] as const;
  private readonly log = new Logger('MercadoPago');

  constructor(
    private readonly token: string,
    private readonly http: typeof fetch = fetch,
    private readonly base = MP_API,
  ) {}

  private async call(method: 'GET' | 'POST', path: string, body?: unknown, idempotencyKey?: string): Promise<any> {
    const res = await this.http(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      this.log.warn(`${method} ${path} -> ${res.status} ${text.slice(0, 500)}`);
      throw new MercadoPagoApiError(res.status, json);
    }
    return json;
  }

  async createCharge(input: CreateChargeInput): Promise<Charge> {
    if (input.method !== 'pix') throw new Error('Cartão pelo Mercado Pago exige o formulário seguro do site (F2)');
    if (!input.payer.email) throw new Error('Mercado Pago exige e-mail do pagador');
    const amount = money(input.amountCents);
    const order = await this.call(
      'POST',
      '/v1/orders',
      {
        type: 'online',
        processing_mode: 'automatic',
        total_amount: amount,
        external_reference: input.externalReference,
        description: input.description.slice(0, 150),
        config: { location: { state_id: 'BR-SP' } },
        transactions: {
          payments: [
            {
              amount,
              payment_method: { id: 'pix', type: 'bank_transfer' },
              expiration_time: isoDurationUntil(input.expiresAt),
            },
          ],
        },
        payer: { email: input.payer.email, first_name: input.payer.name.split(' ')[0] },
      },
      input.idempotencyKey,
    );
    const pm = order?.transactions?.payments?.[0]?.payment_method ?? {};
    return {
      providerRef: order.id,
      status: mapOrderStatus(order.status, order.status_detail),
      pixQrCode: pm.qr_code,
      pixQrBase64: pm.qr_code_base64,
      checkoutUrl: pm.ticket_url,
    };
  }

  async getStatus(providerRef: string): Promise<ChargeStatus> {
    const order = await this.call('GET', `/v1/orders/${encodeURIComponent(providerRef)}`);
    return mapOrderStatus(order?.status, order?.status_detail);
  }

  async refund(providerRef: string, amountCents?: number, opts?: { partial?: boolean; key?: string }) {
    const path = `/v1/orders/${encodeURIComponent(providerRef)}/refund`;
    let order: any;
    if (opts?.partial && amountCents) {
      // Parcial: precisa do id da transação de pagamento (PAY...) da order.
      const cur = await this.call('GET', `/v1/orders/${encodeURIComponent(providerRef)}`);
      const payId = cur?.transactions?.payments?.[0]?.id;
      if (!payId) throw new Error('Order sem transação de pagamento para estorno parcial');
      order = await this.call('POST', path, { transactions: [{ id: payId, amount: money(amountCents) }] }, opts.key ?? `refund:${providerRef}:${amountCents}`);
      const r = (order?.transactions?.refunds ?? []).at(-1);
      return { providerRef: r?.id ?? `${providerRef}:refund:${amountCents}`, status: r?.status === 'processed' ? ('approved' as const) : ('pending' as const) };
    }
    // Corpo vazio = estorno total (do que ainda não foi devolvido).
    order = await this.call('POST', path, undefined, opts?.key ?? `refund:${providerRef}`);
    const r = order?.transactions?.refunds?.[0];
    const done = mapOrderStatus(order?.status, order?.status_detail) === 'refunded' || r?.status === 'processed';
    return { providerRef: r?.id ?? `${providerRef}:refund`, status: done ? ('approved' as const) : ('pending' as const) };
  }

  async cancelCharge(providerRef: string) {
    try {
      await this.call('POST', `/v1/orders/${encodeURIComponent(providerRef)}/cancel`, undefined, `cancel:${providerRef}`);
    } catch (e) {
      // Já pago, já cancelado ou expirado: não bloqueia o fluxo.
      this.log.warn(`Cancelamento da order ${providerRef} não aplicado: ${(e as Error).message}`);
    }
  }
}
