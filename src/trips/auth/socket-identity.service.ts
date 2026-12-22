import { Injectable, Logger } from '@nestjs/common';
import type { Socket } from 'socket.io';
import { socketAuthConfig } from './auth.config';
import { handshakeToken, verifyHs256 } from './jwt.util';

/**
 * R1: REGISTER_DRIVER / REGISTER_USER used to trust the id the client sent,
 * so any socket could take over a driver's identity. Checks the handshake
 * token's sourceType/sourceId against the claimed id.
 */
@Injectable()
export class SocketIdentityService {
  private readonly logger = new Logger(SocketIdentityService.name);

  /** true = allow the registration. In 'log' mode always true. */
  checkRegistration(
    client: Socket,
    role: 'driver' | 'user',
    claimedId: string | number,
  ): boolean {
    const { secret, mode } = socketAuthConfig();
    if (mode === 'off') return true;

    const problem = this.findProblem(client, role, claimedId, secret);
    if (!problem) return true;

    const msg = `[socket-auth:${mode}] ${role} ${claimedId} on socket ${client.id}: ${problem}`;
    if (mode === 'enforce') {
      this.logger.warn(`${msg} — refused`);
      return false;
    }
    this.logger.warn(`${msg} — allowed (log-only)`);
    return true;
  }

  private findProblem(
    client: Socket,
    role: 'driver' | 'user',
    claimedId: string | number,
    secret: string,
  ): string | null {
    if (!secret) return 'JWT_SECRET not configured';
    const token = handshakeToken(client.handshake as never);
    if (!token) return 'no token in handshake';
    const check = verifyHs256(token, secret);
    if (!check.valid) return `token ${check.reason}`;
    const { sourceType, sourceId } = check.claims;
    if (sourceType !== role)
      return `token is for ${sourceType ?? 'unknown'}, not ${role}`;
    if (String(sourceId) !== String(claimedId)) {
      return `token is for ${role} ${sourceId}`;
    }
    return null;
  }
}
