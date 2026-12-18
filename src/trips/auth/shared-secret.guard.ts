import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { restAuthConfig, SHARED_SECRET_HEADER } from './auth.config';

/** R3: /notify-new-trip and /trip-status-update accepted anyone's POST. */
@Injectable()
export class SharedSecretGuard implements CanActivate {
  private readonly logger = new Logger(SharedSecretGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const { secret, mode } = restAuthConfig();
    if (mode === 'off') return true;

    const req = context.switchToHttp().getRequest<Request>();
    const given = req.headers[SHARED_SECRET_HEADER];
    const ok =
      !!secret &&
      typeof given === 'string' &&
      given.length === secret.length &&
      timingSafeEqual(Buffer.from(given), Buffer.from(secret));
    if (ok) return true;

    const why = !secret
      ? 'NEST_SHARED_SECRET not configured'
      : typeof given !== 'string'
        ? `no ${SHARED_SECRET_HEADER} header`
        : 'wrong secret';
    const msg = `[rest-auth:${mode}] ${req.method} ${req.path} from ${req.ip}: ${why}`;
    if (mode === 'enforce') {
      this.logger.warn(`${msg} — refused`);
      return false;
    }
    this.logger.warn(`${msg} — allowed (log-only)`);
    return true;
  }
}
