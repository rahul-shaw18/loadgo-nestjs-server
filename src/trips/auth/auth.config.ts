/**
 * Phase 4 auth rollout (R1-R3). Every check starts in 'log' mode: it only
 * reports what it would refuse, so old app builds and PHP keep working.
 * Switch a check to 'enforce' once logs show legitimate traffic passes.
 *
 * JWT_SECRET            same HS256 secret PHP signs app tokens with (never logged)
 * SOCKET_AUTH_MODE      off | log | enforce  (REGISTER_DRIVER / REGISTER_USER)
 * NEST_SHARED_SECRET    secret PHP sends in the X-LoadGo-Secret header
 * REST_AUTH_MODE        off | log | enforce  (/notify-new-trip, /trip-status-update)
 */
export type AuthMode = 'off' | 'log' | 'enforce';

function readMode(value: string | undefined, fallback: AuthMode): AuthMode {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'off' || v === 'log' || v === 'enforce' ? v : fallback;
}

export function socketAuthConfig(): { secret: string; mode: AuthMode } {
  const secret = process.env.JWT_SECRET ?? '';
  return {
    secret,
    mode: readMode(process.env.SOCKET_AUTH_MODE, secret ? 'log' : 'off'),
  };
}

export function restAuthConfig(): { secret: string; mode: AuthMode } {
  const secret = process.env.NEST_SHARED_SECRET ?? '';
  return {
    secret,
    mode: readMode(process.env.REST_AUTH_MODE, secret ? 'log' : 'off'),
  };
}

export const SHARED_SECRET_HEADER = 'x-loadgo-secret';
