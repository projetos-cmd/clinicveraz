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
  refund(providerRef: string, amountCents: number): Promise<{ providerRef: string; status: 'approved' | 'pending' }>;
}

export const PAYMENTS = Symbol('PAYMENTS');

/**
 * Gateway simulado, para desenvolvimento e staging até as credenciais de teste
 * do Mercado Pago chegarem. O status muda por chamada explícita (simulate).
 */
@Injectable()
export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'fake';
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

  async refund(providerRef: string) {
    FakePaymentProvider.charges.set(providerRef, 'refunded');
    return { providerRef: `fake_refund_${randomUUID()}`, status: 'approved' as const };
  }

  /** Simula o pagador (aprovar/recusar). Só disponível fora de produção. */
  static simulate(providerRef: string, status: 'approved' | 'rejected') {
    FakePaymentProvider.charges.set(providerRef, status);
  }
}

@Global()
@Module({
  providers: [{ provide: PAYMENTS, useClass: FakePaymentProvider }],
  exports: [PAYMENTS],
})
export class PaymentsModule {}
