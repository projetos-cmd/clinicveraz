import { Global, Inject, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';

export const PG_POOL = Symbol('PG_POOL');

export function createPool(): Pool {
  return new Pool({
    connectionString: process.env.DATABASE_URL ?? 'postgres://postgres@localhost:5432/agendamento',
    max: Number(process.env.DB_POOL_MAX ?? 10),
  });
}

@Injectable()
export class Db implements OnModuleDestroy {
  constructor(@Inject(PG_POOL) readonly pool: Pool) {}

  async query<T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query<T>(sql, params);
    return res.rows;
  }

  /** Executa fn numa transação. Use para gravar mudança + domain_event juntos (outbox). */
  async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}

@Global()
@Module({
  providers: [{ provide: PG_POOL, useFactory: createPool }, Db],
  exports: [Db],
})
export class DbModule {}
