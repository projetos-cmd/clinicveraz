/**
 * Runner mínimo de migrations: aplica db/migrations/*.sql em ordem,
 * uma vez cada, registrando em schema_migrations.
 * Uso: DATABASE_URL=... node dist/db/migrate.js
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { createPool } from './db.module';

export async function migrate(dir = join(__dirname, '..', '..', 'db', 'migrations')): Promise<string[]> {
  const pool = createPool();
  const applied: string[] = [];
  try {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set((await pool.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      // Cada arquivo já controla BEGIN/COMMIT; registramos depois do sucesso.
      await pool.query(readFileSync(join(dir, f), 'utf8'));
      await pool.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
      applied.push(f);
    }
  } finally {
    await pool.end();
  }
  return applied;
}

if (require.main === module) {
  migrate()
    .then((a) => console.log(a.length ? `Aplicadas: ${a.join(', ')}` : 'Nada a aplicar'))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
