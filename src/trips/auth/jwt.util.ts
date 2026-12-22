import { createHmac, timingSafeEqual } from 'crypto';

export interface AppTokenClaims {
  sourceId?: string | number;
  sourceType?: string;
  exp?: number;
  [key: string]: unknown;
}

export type JwtCheck =
  | { valid: true; claims: AppTokenClaims }
  | { valid: false; reason: string };

function b64urlDecode(part: string): Buffer {
  return Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Verifies an HS256 JWT as PHP's firebase/php-jwt issues it. No dependency. */
export function verifyHs256(
  token: string,
  secret: string,
  nowMs = Date.now(),
): JwtCheck {
  const parts = token.split('.');
  if (parts.length !== 3) return { valid: false, reason: 'malformed token' };
  const [h, p, sig] = parts;
  let header: { alg?: string };
  let claims: AppTokenClaims;
  try {
    header = JSON.parse(b64urlDecode(h).toString('utf8')) as { alg?: string };
    claims = JSON.parse(b64urlDecode(p).toString('utf8')) as AppTokenClaims;
  } catch {
    return { valid: false, reason: 'unreadable token' };
  }
  if (header.alg !== 'HS256')
    return { valid: false, reason: `unexpected alg ${header.alg}` };
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const given = b64urlDecode(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { valid: false, reason: 'bad signature' };
  }
  if (typeof claims.exp === 'number' && claims.exp * 1000 < nowMs) {
    return { valid: false, reason: 'expired' };
  }
  return { valid: true, claims };
}

/** Token from the socket handshake: auth.token, then the Authorization header. */
export function handshakeToken(handshake: {
  auth?: Record<string, unknown>;
  headers?: Record<string, unknown>;
}): string | null {
  const fromAuth = handshake.auth?.token;
  if (typeof fromAuth === 'string' && fromAuth.trim()) {
    return fromAuth.trim().replace(/^Bearer\s+/i, '');
  }
  const header = handshake.headers?.authorization;
  if (typeof header === 'string' && /^Bearer\s+/i.test(header)) {
    return header.replace(/^Bearer\s+/i, '').trim();
  }
  return null;
}
