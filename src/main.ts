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
  // Site da cliente (F2) servido pela própria API: mesmo endereço, sem CORS.
  const root = join(__dirname, '..');
  app.useStaticAssets(join(root, 'brand'), { prefix: '/brand/', maxAge: '1d' });
  app.useStaticAssets(join(root, 'web'), { index: 'index.html', maxAge: '5m' });
  app.useGlobalFilters(new ProblemFilter());
  app.enableShutdownHooks();
  return app;
}

if (require.main === module) {
  createApp().then((app) => app.listen(Number(process.env.PORT ?? 3000)));
}
