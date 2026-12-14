import { CanActivate, ExecutionContext, HttpStatus, Injectable, SetMetadata, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'crypto';
import { promisify } from 'util';
import { readPayload, signPayload } from '../common/auth';
import { ProblemException } from '../common/problem';
import { Db } from '../db/db.module';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export type StaffRole = 'admin' | 'gerente' | 'vendedor' | 'recepcao';

/** O que cada papel enxerga. Mudar acesso de alguém = mudar esta tabela. */
export const PERMISSIONS = {
  catalogo: ['admin', 'gerente'],
  reservar: ['admin', 'gerente', 'vendedor', 'recepcao'],
  agenda: ['admin', 'gerente', 'recepcao', 'vendedor'],
  operar_agenda: ['admin', 'recepcao'], // check-in, concluir, falta, cancelar
  equipe: ['admin'],
  unidades: ['admin'], // criar, editar, arquivar unidade
  fechamentos: ['admin', 'gerente'], // fechar dia ou período
  remover_item: ['admin', 'gerente'],
  profissionais: ['admin', 'gerente'], // cadastro de quem aplica (para registrar ao concluir)
} as const satisfies Record<string, readonly StaffRole[]>;
export type Permission = keyof typeof PERMISSIONS;

/** Desconto manual máximo por cargo, em % do preço de tabela (null = sem limite). */
export const DISCOUNT_CAP: Record<StaffRole, number | null> = { admin: null, gerente: 20, vendedor: 10, recepcao: 0 };
export const permissionsOf = (role: StaffRole) => (Object.keys(PERMISSIONS) as Permission[]).filter((p) => (PERMISSIONS[p] as readonly string[]).includes(role));

export const ROLE_LABEL: Record<StaffRole, string> = { admin: 'Administrador', gerente: 'Gerente', vendedor: 'Vendas', recepcao: 'Recepção' };

// ---------------------------------------------------------------- senha
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 32);
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`;
}
export async function checkPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, s, k] = stored.split('$');
  if (alg !== 'scrypt' || !s || !k) return false;
  const want = Buffer.from(k, 'base64url');
  const got = await scrypt(pw, Buffer.from(s, 'base64url'), want.length);
  return timingSafeEqual(got, want);
}
export const PASSWORD_RULE = 'A senha precisa de pelo menos 10 caracteres';
export const validPassword = (pw: string) => typeof pw === 'string' && pw.length >= 10 && pw.length <= 200;

// ---------------------------------------------------------------- token
export interface StaffClaims {
  typ: 'staff';
  sub: string;
  org: string;
  exp: number;
}
export const STAFF_TOKEN_TTL = 12 * 60 * 60;
export const issueStaffToken = (id: string, org: string, now = Date.now()) =>
  signPayload({ typ: 'staff', sub: id, org, exp: Math.floor(now / 1000) + STAFF_TOKEN_TTL } satisfies StaffClaims);

export interface StaffUser {
  id: string;
  organization_id: string;
  name: string;
  email: string;
  role: StaffRole;
  /** Unidades que a pessoa enxerga; vazio = todas. */
  clinic_ids: string[];
}

/** A pessoa pode ver/operar esta unidade? */
export const seesClinic = (u: StaffUser, clinicId: string) => !u.clinic_ids?.length || u.clinic_ids.includes(clinicId);
/** Vendas enxerga só as reservas que ela mesma fez. */
export const onlyOwnBookings = (u: StaffUser) => u.role === 'vendedor';

const REQUIRE = 'staff:permission';
/** Exige login da equipe; com permissão, exige também o papel certo. */
export const Requires = (p?: Permission) => SetMetadata(REQUIRE, p ?? null);

@Injectable()
export class StaffGuard implements CanActivate {
  constructor(
    private readonly db: Db,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const h: string | undefined = req.headers['authorization'];
    const claims = h?.startsWith('Bearer ') ? readPayload<StaffClaims>(h.slice(7)) : null;
    if (!claims || claims.typ !== 'staff') throw new ProblemException(HttpStatus.UNAUTHORIZED, 'unauthorized', 'Entre de novo no painel');
    // Consulta a cada pedido: desativar alguém ou trocar o papel vale na hora.
    const u = (
      await this.db.query<StaffUser & { active: boolean }>(`SELECT id, organization_id, name, email, role, active, clinic_ids FROM staff_user WHERE id = $1`, [claims.sub])
    )[0];
    if (!u || !u.active) throw new ProblemException(HttpStatus.UNAUTHORIZED, 'unauthorized', 'Acesso desativado');
    const need = this.reflector.getAllAndOverride<Permission | null>(REQUIRE, [ctx.getHandler(), ctx.getClass()]);
    if (need && !(PERMISSIONS[need] as readonly string[]).includes(u.role)) {
      throw new ProblemException(HttpStatus.FORBIDDEN, 'forbidden', 'Seu perfil não tem acesso a esta área');
    }
    req.staff = u;
    return true;
  }
}

export const Staff = createParamDecorator((_: unknown, ctx: ExecutionContext): StaffUser => ctx.switchToHttp().getRequest().staff);
