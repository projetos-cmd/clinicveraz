import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Module,
  OnModuleDestroy,
  OnModuleInit,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { AvailabilityModule } from '../availability/availability.controller';
import { Customer, CustomerClaims, CustomerGuard } from '../common/auth';
import { badRequest, notFound } from '../common/problem';
import { Db } from '../db/db.module';
import { FakePaymentProvider, PAYMENTS, PaymentProvider } from '../payments/payments';
import { BookingService } from './booking.service';

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const AppointmentInput = z.object({
  clinic_id: UUID,
  /** Compatibilidade: um procedimento, quantidade mínima. */
  service_id: UUID.optional(),
  /** Sacola: procedimentos e quantidades (ex.: 2 ml). */
  items: z.array(z.object({ service_id: UUID, quantity: z.number().int().min(1).max(20) })).min(1).max(10).optional(),
  /** Presente: dados de quem vai ser atendida, se não for quem paga. */
  beneficiary: z.object({ name: z.string().trim().min(2).max(120), phone_e164: z.string().regex(/^\+[1-9][0-9]{7,14}$/) }).optional(),
  starts_at: z.string().min(10),
  lead_id: UUID.optional(),
  payment_method: z.enum(['pix', 'credit_card']).default('pix'),
  /** Versão da política de cancelamento que a cliente aceitou na tela. */
  cancel_policy_version: z.number().int().positive(),
});

function requireIdempotencyKey(key?: string): string {
  if (!key || key.length < 8 || key.length > 128) throw badRequest('Cabeçalho Idempotency-Key obrigatório (8 a 128 caracteres)');
  return key;
}

@Controller('appointments')
@UseGuards(CustomerGuard)
export class AppointmentController {
  constructor(private readonly booking: BookingService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(@Customer() me: CustomerClaims, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    const r = AppointmentInput.safeParse(body);
    if (!r.success) throw badRequest(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    return this.booking.createHold(me.sub, r.data, requireIdempotencyKey(key), 'site');
  }

  @Get(':id')
  get(@Customer() me: CustomerClaims, @Param('id', ParseUUIDPipe) id: string) {
    return this.booking.viewForCustomer(id, me.sub);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@Customer() me: CustomerClaims, @Param('id', ParseUUIDPipe) id: string, @Body() body: { reason?: string } = {}) {
    return this.booking.cancelByCustomer(id, me.sub, body?.reason?.slice(0, 500));
  }
}

/**
 * Atalhos só para desenvolvimento e staging (provedores simulados).
 * Em produção, todas as rotas respondem 404.
 */
@Controller('dev')
export class DevController {
  constructor(
    private readonly booking: BookingService,
    private readonly db: Db,
    @Inject(PAYMENTS) private readonly payments: PaymentProvider,
  ) {}

  private guard() {
    if (process.env.APP_ENV === 'production' || !(this.payments instanceof FakePaymentProvider)) throw notFound('Rota não disponível');
  }

  /** Simula o cliente pagando (ou tendo o pagamento recusado) e o aviso do gateway chegando. */
  @Post('payments/:paymentId/simulate')
  @HttpCode(HttpStatus.OK)
  async simulate(@Param('paymentId', ParseUUIDPipe) paymentId: string, @Body() body: { status?: 'approved' | 'rejected' } = {}) {
    this.guard();
    const p = (await this.db.query<{ provider_ref: string }>(`SELECT provider_ref FROM payment WHERE id = $1`, [paymentId]))[0];
    if (!p?.provider_ref) throw notFound('Pagamento não encontrado');
    FakePaymentProvider.simulate(p.provider_ref, body?.status === 'rejected' ? 'rejected' : 'approved');
    return this.booking.applyPaymentStatus(p.provider_ref, await this.payments.getStatus(p.provider_ref));
  }

  /** Roda a expiração de holds agora (opcionalmente fingindo outro "agora"). */
  @Post('expire-holds')
  @HttpCode(HttpStatus.OK)
  async expire(@Query('now') now?: string) {
    this.guard();
    return { expired: await this.booking.expireHolds(now ? new Date(now) : new Date()) };
  }
}

/** Libera horários de reservas não pagas a cada 30 s (uma instância no MVP). */
@Injectable()
export class HoldExpirer implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('HoldExpirer');
  private timer?: NodeJS.Timeout;
  constructor(private readonly booking: BookingService) {}

  onModuleInit() {
    if (process.env.HOLD_EXPIRER === 'off') return;
    this.timer = setInterval(() => {
      this.booking
        .expireHolds()
        .then((n) => n && this.log.log(`${n} reserva(s) expirada(s)`))
        .catch((e) => this.log.error(e));
      this.booking
        .pollPending()
        .then((n) => n && this.log.log(`${n} pagamento(s) atualizado(s) pela consulta ao gateway`))
        .catch((e) => this.log.error(e));
    }, 30_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}

@Module({
  imports: [AvailabilityModule],
  controllers: [AppointmentController, DevController],
  providers: [BookingService, HoldExpirer, CustomerGuard],
  exports: [BookingService],
})
export class BookingModule {}
