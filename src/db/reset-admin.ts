import { createPool } from './db.module';
import { hashPassword } from '../staff/staff-auth';

/**
 * Redefine a senha do administrador principal (ADMIN_EMAIL) com o valor do cofre
 * (ADMIN_INITIAL_PASSWORD, vindo do Secrets Manager) e destrava o login.
 * Roda no servidor único (docker exec via SSM) pelo workflow "Redefinir senha do administrador".
 * Nunca imprime a senha.
 */
export async function resetAdmin(): Promise<string> {
  const email = process.env.ADMIN_EMAIL;
  const pw = process.env.ADMIN_INITIAL_PASSWORD;
  if (!email || !pw) throw new Error('ADMIN_EMAIL e ADMIN_INITIAL_PASSWORD são obrigatórios');
  if (pw.length < 12) throw new Error('Senha do cofre curta demais');
  const pool = createPool();
  try {
    const hash = await hashPassword(pw);
    const r = await pool.query(
      `UPDATE staff_user SET password_hash = $2, active = true, role = 'admin', failed_logins = 0, locked_until = NULL, updated_at = now()
        WHERE lower(email) = lower($1)`,
      [email, hash],
    );
    if (r.rowCount) return `senha redefinida e acesso destravado para ${email}`;
    const org = (await pool.query<{ id: string }>('SELECT id FROM organization ORDER BY created_at LIMIT 1')).rows[0];
    if (!org) throw new Error('Nenhuma organização no banco');
    await pool.query(`INSERT INTO staff_user (organization_id, name, email, role, password_hash) VALUES ($1, 'Administrador', lower($2), 'admin', $3)`, [org.id, email, hash]);
    return `administrador criado: ${email}`;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  resetAdmin()
    .then((m) => console.log(m))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
