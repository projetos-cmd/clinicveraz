import { Global, Injectable, Module } from '@nestjs/common';
import { randomUUID } from 'crypto';

export type ChargeStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'refunded';

export interface CreateChargeInput {
  amountCents: number;
  method: 'pix' | 'credit_card';
  expiresAt: Date;
  description: string; // sem dado de saúde: vai para o extrato do cliente
  idempotencyKey: string;
  payer: { name: string; phoneE164: string; email?: string | null };
  externalReference: string; // payment.id
}

export interface Charge {
  providerRef: string;
  status: ChargeStatus;
  pixQrCode?: string;
  pixQrBase64?: string;
  checkoutUrl?: string;
}

/** Interface do gateway. O adapter do Mercado Pago implementa a mesma coisa. */
export interface PaymentProvider {
  readonly name: string;
  createCharge(input: CreateChargeInput): Promise<Charge>;
  getStatus(providerRef: string): Promise<ChargeStatus>;
  /** Estorno. Com `partial`, devolve só `amountCents` (vários parciais podem somar até o valor pago). */
  refund(providerRef: string, amountCents: number, opts?: { partial?: boolean; key?: string }): Promise<{ providerRef: string; status: 'approved' | 'pending' }>;
  /** Cancela uma cobrança ainda não paga (melhor esforço). */
  cancelCharge(providerRef: string): Promise<void>;
  /** Exige e-mail do pagador? (Mercado Pago: sim) */
  readonly requiresPayerEmail: boolean;
  /** Métodos suportados pelo backend sem formulário seguro no front. */
  readonly serverSideMethods: ReadonlyArray<'pix' | 'credit_card'>;
}

export const PAYMENTS = Symbol('PAYMENTS');

/**
 * Gateway simulado, para desenvolvimento e staging até as credenciais de teste
 * do Mercado Pago chegarem. O status muda por chamada explícita (simulate).
 */
@Injectable()
export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'fake';
  readonly requiresPayerEmail = false;
  readonly serverSideMethods = ['pix', 'credit_card'] as const;
  private static readonly charges = new Map<string, ChargeStatus>();

  async createCharge(input: CreateChargeInput): Promise<Charge> {
    const providerRef = `fake_${randomUUID()}`;
    FakePaymentProvider.charges.set(providerRef, 'pending');
    return input.method === 'pix'
      ? { providerRef, status: 'pending', pixQrCode: `PIX-SIMULADO-${providerRef}`, pixQrBase64: '' }
      : { providerRef, status: 'pending', checkoutUrl: `https://pagamento-simulado.invalid/${providerRef}` };
  }

  async getStatus(providerRef: string): Promise<ChargeStatus> {
    return FakePaymentProvider.charges.get(providerRef) ?? 'pending';
  }

  static readonly partialRefunds: Array<{ providerRef: string; amountCents: number }> = [];

  async refund(providerRef: string, amountCents: number, opts?: { partial?: boolean }) {
    if (opts?.partial) FakePaymentProvider.partialRefunds.push({ providerRef, amountCents });
    else FakePaymentProvider.charges.set(providerRef, 'refunded');
    return { providerRef: `fake_refund_${randomUUID()}`, status: 'approved' as const };
  }

  async cancelCharge(providerRef: string) {
    if (FakePaymentProvider.charges.get(providerRef) === 'pending') FakePaymentProvider.charges.set(providerRef, 'expired');
  }

  /** Simula o pagador (aprovar/recusar). Só disponível fora de produção. */
  static simulate(providerRef: string, status: 'approved' | 'rejected') {
    FakePaymentProvider.charges.set(providerRef, status);
  }
}

export function paymentProviderFromEnv(): PaymentProvider {
  if (process.env.PAYMENT_PROVIDER === 'mercadopago') {
    const token = process.env.MP_ACCESS_TOKEN;
    if (!token) throw new Error('PAYMENT_PROVIDER=mercadopago exige MP_ACCESS_TOKEN');
    // require tardio: evita ciclo de import entre os dois arquivos
    const { MercadoPagoProvider } = require('./mercadopago');
    return new MercadoPagoProvider(token);
  }
  return new FakePaymentProvider();
}

@Global()
@Module({
  providers: [{ provide: PAYMENTS, useFactory: paymentProviderFromEnv }],
  exports: [PAYMENTS],
})
export class PaymentsModule {}
