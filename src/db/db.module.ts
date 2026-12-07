import { Global, Inject, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';

export const PG_POOL = Symbol('PG_POOL');

/**
 * Conexão: DATABASE_URL (local/testes) ou variáveis DB_* (nuvem, senha vinda do
 * Secrets Manager). DB_SSL=true liga TLS, exigido pelo RDS.
 */
export function createPool(): Pool {
  const max = Number(process.env.DB_POOL_MAX ?? 10);
  if (process.env.DB_HOST) {
    return new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? 5432),
      database: process.env.DB_NAME ?? 'agendamento',
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      // Staging: TLS sem validar a CA. Produção: validar com o bundle de CA do RDS.
      ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
      max,
      // Mantém as conexões abertas: reabrir com TLS no RDS custava ~2 s na primeira visita depois de um tempo parado.
      idleTimeoutMillis: 0,
      keepAlive: true,
    });
  }
  return new Pool({
    connectionString: process.env.DATABASE_URL ?? 'postgres://postgres@localhost:5432/agendamento',
    max,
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
