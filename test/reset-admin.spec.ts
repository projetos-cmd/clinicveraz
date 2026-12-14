import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { resetAdmin } from '../src/db/reset-admin';
import { join } from 'path';
import { checkPassword } from '../src/staff/staff-auth';

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp';
const DB_NAME = 'agendamento_reset_admin';
const DB_URL = ADMIN_URL.replace('/postgres?', `/${DB_NAME}?`);

describe('redefinir senha do administrador', () => {
  let url: string;
  let pool: Pool;
  beforeAll(async () => {
    const admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();
    url = DB_URL;
    process.env.DATABASE_URL = url;
    const { migrate } = require('../dist/db/migrate');
    await migrate(join(__dirname, '..', 'db', 'migrations'));
    pool = new Pool({ connectionString: url });
    await pool.query(`INSERT INTO organization (name) VALUES ('Radiance')`);
  });
  afterAll(async () => { await pool.end(); delete process.env.ADMIN_EMAIL; delete process.env.ADMIN_INITIAL_PASSWORD; });

  it('troca a senha, destrava e reativa; cria se não existir; recusa senha curta', async () => {
    process.env.ADMIN_EMAIL = 'Dono@Radiance.test';
    process.env.ADMIN_INITIAL_PASSWORD = 'senha-nova-do-cofre-1';
    expect(await resetAdmin()).toMatch(/criado/);
    await pool.query(`UPDATE staff_user SET failed_logins = 5, locked_until = now() + interval '1 hour', active = false WHERE email = 'dono@radiance.test'`);
    process.env.ADMIN_INITIAL_PASSWORD = 'outra-senha-do-cofre-2';
    expect(await resetAdmin()).toMatch(/redefinida/);
    const u = (await pool.query(`SELECT * FROM staff_user WHERE email = 'dono@radiance.test'`)).rows[0];
    expect(u).toMatchObject({ failed_logins: 0, locked_until: null, active: true, role: 'admin' });
    expect(await checkPassword('outra-senha-do-cofre-2', u.password_hash)).toBe(true);
    process.env.ADMIN_INITIAL_PASSWORD = 'curta';
    await expect(resetAdmin()).rejects.toThrow(/curta/);
  });
});
