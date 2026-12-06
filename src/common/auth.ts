import { CanActivate, ExecutionContext, HttpStatus, Injectable, createParamDecorator } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { ProblemException } from './problem';

/**
 * Token curto do cliente, emitido após o código de verificação (OTP).
 * Formato: base64url(payload).base64url(HMAC-SHA256). Sem dependência externa.
 */
export interface CustomerClaims {
  sub: string; // customer.id
  phone: string;
  exp: number; // epoch segundos
}

export const TOKEN_TTL_SECONDS = 60 * 60;

function secret(): string {
  const s = process.env.TOKEN_SECRET;
  if (s && s.length >= 32) return s;
  if (process.env.APP_ENV === 'production') throw new Error('TOKEN_SECRET ausente ou curto em produção');
  return 'dev-only-secret-not-for-production-use-000000';
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const sign = (data: string) => createHmac('sha256', secret()).update(data).digest();

export function issueCustomerToken(customerId: string, phone: string, now = Date.now()): { token: string; expiresIn: number } {
  const payload: CustomerClaims = { sub: customerId, phone, exp: Math.floor(now / 1000) + TOKEN_TTL_SECONDS };
  const body = b64(JSON.stringify(payload));
  return { token: `${body}.${b64(sign(body))}`, expiresIn: TOKEN_TTL_SECONDS };
}

export function verifyCustomerToken(token: string, now = Date.now()): CustomerClaims | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = sign(body);
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as CustomerClaims & { typ?: string };
    if (claims.typ) return null; // token da equipe não vale como token de cliente
    return claims.exp * 1000 > now ? claims : null;
  } catch {
    return null;
  }
}

/** HMAC usado para guardar códigos OTP sem gravar o código. */
export const hmacHex = (value: string) => createHmac('sha256', secret()).update(value).digest('hex');

@Injectable()
export class CustomerGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const h: string | undefined = req.headers['authorization'];
    const claims = h?.startsWith('Bearer ') ? verifyCustomerToken(h.slice(7)) : null;
    if (!claims) throw new ProblemException(HttpStatus.UNAUTHORIZED, 'unauthorized', 'Token ausente, inválido ou expirado');
    req.customer = claims;
    return true;
  }
}

export const Customer = createParamDecorator((_: unknown, ctx: ExecutionContext): CustomerClaims => ctx.switchToHttp().getRequest().customer);

/** Assina e confere payloads genéricos com o mesmo segredo (usado pelo painel da equipe). */
export function signPayload(payload: object): string {
  const body = b64(JSON.stringify(payload));
  return `${body}.${b64(sign(body))}`;
}
export function readPayload<T extends { exp: number }>(token: string, now = Date.now()): T | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = sign(body);
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as T;
    return p.exp * 1000 > now ? p : null;
  } catch {
    return null;
  }
}
