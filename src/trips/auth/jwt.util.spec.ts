import { createHmac } from 'crypto';
import { handshakeToken, verifyHs256 } from './jwt.util';

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sign(claims: object, secret: string, alg = 'HS256'): string {
  const head = b64({ alg, typ: 'JWT' });
  const body = b64(claims);
  const sig = createHmac('sha256', secret)
    .update(`${head}.${body}`)
    .digest('base64url');
  return `${head}.${body}.${sig}`;
}

describe('verifyHs256', () => {
  const secret = 'test-secret';

  it('accepts a valid token and returns its claims', () => {
    const r = verifyHs256(
      sign({ sourceType: 'driver', sourceId: 26 }, secret),
      secret,
    );
    expect(r).toEqual({
      valid: true,
      claims: { sourceType: 'driver', sourceId: 26 },
    });
  });

  it('rejects a token signed with another secret', () => {
    expect(verifyHs256(sign({ sourceId: 26 }, 'other'), secret)).toMatchObject({
      valid: false,
      reason: 'bad signature',
    });
  });

  it('rejects an expired token', () => {
    const r = verifyHs256(sign({ exp: 1000 }, secret), secret, 2_000_000);
    expect(r).toMatchObject({ valid: false, reason: 'expired' });
  });

  it('rejects alg none', () => {
    const t = `${b64({ alg: 'none' })}.${b64({ sourceId: 1 })}.`;
    expect(verifyHs256(t, secret).valid).toBe(false);
  });

  it('reads the token from auth or the Authorization header', () => {
    expect(handshakeToken({ auth: { token: 'Bearer abc' } })).toBe('abc');
    expect(handshakeToken({ headers: { authorization: 'Bearer xyz' } })).toBe(
      'xyz',
    );
    expect(handshakeToken({})).toBeNull();
  });
});
