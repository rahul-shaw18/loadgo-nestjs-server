import { Injectable, Logger } from '@nestjs/common';
import { TripId, tripIdKey } from '../utils/trip-id.util';

/**
 * Trip status codes: 1 requested, 2 accepted, 3 revoked, 4 started,
 * 5 completed, 6 cancelled by user, 7 cancelled by driver, 8 request timeout.
 */
export const TERMINAL_TRIP_STATUSES: ReadonlySet<number> = new Set([
  3, 5, 6, 7, 8,
]);

const ALLOWED_TRANSITIONS: Record<number, readonly number[]> = {
  1: [2, 3, 6, 8],
  2: [3, 4, 6, 7],
  4: [5, 6, 7],
};

/** Position in the lifecycle; every terminal status ranks last. */
function lifecycleRank(status: number): number {
  if (TERMINAL_TRIP_STATUSES.has(status)) return 4;
  if (status === 4) return 3;
  if (status === 2) return 2;
  return 1;
}

export type TransitionVerdict = 'apply' | 'duplicate' | 'conflict';

/**
 * R5/R7: decide whether moving a trip from `current` to `target` is a real
 * change, a repeat of something already done, or not allowed.
 * - unknown current (lookup failed) → apply (never block on a failed read)
 * - same status → duplicate
 * - current terminal → conflict (nothing follows the end of a trip)
 * - allowed transition → apply
 * - target behind current (e.g. accept retried after start) → duplicate
 * - anything else (e.g. start before accept) → conflict
 */
export function classifyTransition(
  current: number | null,
  target: number,
): TransitionVerdict {
  if (current === null || !Number.isFinite(current)) return 'apply';
  if (current === target) return 'duplicate';
  if (TERMINAL_TRIP_STATUSES.has(current)) return 'conflict';
  const allowed = ALLOWED_TRANSITIONS[current];
  if (!allowed) return 'apply';
  if (allowed.includes(target)) return 'apply';
  if (lifecycleRank(target) < lifecycleRank(current)) return 'duplicate';
  return 'conflict';
}

const STATUS_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Remembers which lifecycle statuses Nest has already broadcast per trip, and
 * which ones a socket handler is writing to PHP right now.
 *
 * Why: PHP's patchLiveTripData.php POSTs /trip-status-update synchronously
 * inside the PATCH that the socket handler sends, so every socket-driven change
 * used to reach the customer twice (once from REST with a thin payload, once
 * from the socket path). REST updates are never rejected; only their
 * broadcast is skipped when it repeats or goes backwards.
 */
@Injectable()
export class TripStatusRegistryService {
  private readonly logger = new Logger(TripStatusRegistryService.name);
  private readonly lastBroadcast = new Map<
    string,
    { status: number; at: number }
  >();
  private readonly inFlight = new Map<string, Map<number, number>>();
  private writesSinceSweep = 0;

  /** A socket handler is about to PATCH this status to PHP. */
  beginLocalWrite(tripId: TripId, status: number): void {
    const key = tripIdKey(tripId);
    const statuses = this.inFlight.get(key) ?? new Map<number, number>();
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
    this.inFlight.set(key, statuses);
  }

  endLocalWrite(tripId: TripId, status: number): void {
    const key = tripIdKey(tripId);
    const statuses = this.inFlight.get(key);
    if (!statuses) return;
    const count = (statuses.get(status) ?? 0) - 1;
    if (count > 0) statuses.set(status, count);
    else statuses.delete(status);
    if (statuses.size === 0) this.inFlight.delete(key);
  }

  isLocalWriteInFlight(tripId: TripId, status: number): boolean {
    return this.inFlight.get(tripIdKey(tripId))?.has(status) ?? false;
  }

  getLastBroadcast(tripId: TripId): number | null {
    const entry = this.lastBroadcast.get(tripIdKey(tripId));
    if (!entry) return null;
    if (Date.now() - entry.at > STATUS_TTL_MS) {
      this.lastBroadcast.delete(tripIdKey(tripId));
      return null;
    }
    return entry.status;
  }

  recordBroadcast(tripId: TripId, status: number): void {
    this.lastBroadcast.set(tripIdKey(tripId), { status, at: Date.now() });
    this.writesSinceSweep += 1;
    if (this.writesSinceSweep >= 500) {
      this.sweep();
    }
  }

  /** A new offer cycle (notify-new-trip) starts the trip's history afresh. */
  reset(tripId: TripId): void {
    this.lastBroadcast.delete(tripIdKey(tripId));
  }

  /**
   * Whether a status that arrived over REST (from PHP) should be broadcast.
   * Returns a reason when it should be skipped.
   */
  checkRemoteUpdate(
    tripId: TripId,
    status: number,
  ): { broadcast: true } | { broadcast: false; reason: string } {
    if (this.isLocalWriteInFlight(tripId, status)) {
      return {
        broadcast: false,
        reason: 'socket handler is applying this status and will broadcast it',
      };
    }
    // PHP is the source of truth, so a forward jump it reports (e.g. 2 → 5
    // when an admin completes a trip) is still broadcast. Only repeats and
    // moves backwards / after the end are held back.
    const last = this.getLastBroadcast(tripId);
    if (last === null) {
      return { broadcast: true };
    }
    if (last === status) {
      return { broadcast: false, reason: `status ${status} already broadcast` };
    }
    if (
      TERMINAL_TRIP_STATUSES.has(last) ||
      lifecycleRank(status) < lifecycleRank(last)
    ) {
      return {
        broadcast: false,
        reason: `stale/out-of-order: last broadcast ${last}, got ${status}`,
      };
    }
    return { broadcast: true };
  }

  private sweep(): void {
    this.writesSinceSweep = 0;
    const cutoff = Date.now() - STATUS_TTL_MS;
    let removed = 0;
    for (const [key, entry] of this.lastBroadcast) {
      if (entry.at < cutoff) {
        this.lastBroadcast.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.logger.debug(`Swept ${removed} old trip status entries`);
    }
  }
}
