import compression from 'compression';
import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'node:path';
import { AvailabilityModule } from './availability/availability.controller';
import { BookingModule } from './booking/booking.controller';
import { IdentityModule } from './identity/identity.controller';
import { MessagingModule } from './messaging/messaging';
import { PaymentsModule } from './payments/payments';
import { ProblemFilter } from './common/problem';
import { Db, DbModule } from './db/db.module';
import { StaffModule } from './staff/staff.controller';

@Controller('health')
class HealthController {
  constructor(private readonly db: Db) {}

  @Get()
  async health() {
    await this.db.query('SELECT 1');
    return { status: 'ok' };
  }
}

@Module({
  imports: [DbModule, MessagingModule, PaymentsModule, AvailabilityModule, IdentityModule, BookingModule, StaffModule],
  controllers: [HealthController],
})
export class AppModule {}

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn', 'log'] });
  app.setGlobalPrefix('v1');
  // Compacta respostas (a agenda de 30 dias cai de ~125 KB para ~6 KB): pesa muito no 4G.
  app.use(compression({ threshold: 1024 }));
  // Site da cliente (F2) servido pela própria API: mesmo endereço, sem CORS.
  const root = join(__dirname, '..');
  // Uso só interno (PUBLIC_SITE=off): o site da cliente sai do ar e todo endereço leva ao painel da equipe.
  if (process.env.PUBLIC_SITE === 'off') {
    const OPEN = /^\/(v1|equipe|brand)(\/|$)|^\/marca\.js$/;
    app.use((req: any, res: any, next: any) => (req.method === 'GET' && !OPEN.test(req.path) ? res.redirect(302, '/equipe/') : next()));
  }
  app.useStaticAssets(join(root, 'brand'), { prefix: '/brand/', maxAge: '1d' });
  app.useStaticAssets(join(root, 'web'), { index: 'index.html', maxAge: '5m' });
  // Endereço curto da unidade (/penha) abre o site já na unidade; o app lê o caminho.
  const RESERVED = new Set(['v1', 'brand', 'equipe']);
  app.getHttpAdapter().getInstance().get(/^\/([a-z0-9-]+)\/?$/, (req: any, res: any, next: any) => {
    if (RESERVED.has(req.params[0])) return next();
    res.sendFile(join(root, 'web', 'index.html'));
  });
  app.useGlobalFilters(new ProblemFilter());
  app.enableShutdownHooks();
  return app;
}

if (require.main === module) {
  createApp().then((app) => app.listen(Number(process.env.PORT ?? 3000)));
}
