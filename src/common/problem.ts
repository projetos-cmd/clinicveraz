import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';

/** Códigos estáveis do contrato (components.schemas.Problem.code). */
export type ProblemCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'not_found'
  | 'slot_taken'
  | 'discount_over_limit'
  | 'last_item'
  | 'hold_expired'
  | 'invalid_transition'
  | 'anamnesis_required'
  | 'outside_cancel_window'
  | 'otp_invalid'
  | 'rate_limited'
  | 'otp_send_failed'
  | 'payer_email_required'
  | 'payment_method_unavailable'
  | 'payment_gateway_error'
  | 'forbidden'
  | 'conflict'
  | 'cancel_via_whatsapp'
  | 'cancel_policy_outdated'
  | 'nothing_paid';

export class ProblemException extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: ProblemCode,
    readonly detail?: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super({ code, detail }, status);
  }
}

export const notFound = (detail: string) => new ProblemException(HttpStatus.NOT_FOUND, 'not_found', detail);
export const badRequest = (detail: string) => new ProblemException(HttpStatus.BAD_REQUEST, 'invalid_request', detail);

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly log = new Logger('Problem');

  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code: string = 'internal_error';
    let detail: string | undefined;
    let extra: Record<string, unknown> = {};

    if (err instanceof ProblemException) {
      status = err.getStatus();
      code = err.code;
      detail = err.detail;
      extra = err.extra ?? {};
    } else if (err instanceof HttpException) {
      status = err.getStatus();
      code = status === 404 ? 'not_found' : status === 401 ? 'unauthorized' : 'invalid_request';
      detail = err.message;
    } else {
      this.log.error(err);
    }

    res
      .status(status)
      .type('application/problem+json')
      .json({ type: `https://docs.exemplo.com.br/problems/${code}`, title: HttpStatus[status] ?? 'Error', status, code, detail, ...extra });
  }
}
