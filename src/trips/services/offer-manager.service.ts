import { Injectable, Logger } from '@nestjs/common';
import { Server } from 'socket.io';
import {
  SCREEN_TIMER_MS,
  ROTATION_GAP_MS,
  OFFER_PUSH_DEDUPE_MS,
  TRIP_STATUS,
} from '../../config/app.config';
import { EVENTS } from '../../config/events.constant';
import { DriverQueueService, QueueEntry } from './driver-queue.service';
import { ConnectionManagerService } from './connection-manager.service';
import { DriverStateService } from './driver-state.service';
import { TripRejectionCooldownService } from './trip-rejection-cooldown.service';
import { BackendApiService } from './backend-api.service';
import { TripEventEmitterService } from './trip-event-emitter.service';
import { TripId, tripIdKey, tripIdsEqual } from '../utils/trip-id.util';

interface ActiveOffer {
  tripId: TripId;
  screenTimerId: NodeJS.Timeout;
}

const OFFER_INELIGIBLE_REASONS: Record<number, string> = {
  [TRIP_STATUS.ACCEPTED]: 'already accepted',
  3: 'revoked',
  [TRIP_STATUS.STARTED]: 'already started',
  [TRIP_STATUS.COMPLETED]: 'completed',
  [TRIP_STATUS.CANCELLED_BY_USER]: 'cancelled by user',
  [TRIP_STATUS.CANCELLED_BY_DRIVER]: 'cancelled by driver',
  8: 'expired',
};

const TERMINAL_OFFER_STATUSES = new Set([
  TRIP_STATUS.ACCEPTED,
  3, // REVOKED
  TRIP_STATUS.STARTED,
  TRIP_STATUS.COMPLETED,
  TRIP_STATUS.CANCELLED_BY_USER,
  TRIP_STATUS.CANCELLED_BY_DRIVER,
  TRIP_STATUS.REQUEST_TIMEOUT,
]);

type TripOfferValidation =
  | { ok: true; reason?: string }
  | { ok: false; reason: string; remove: boolean };

@Injectable()
export class OfferManagerService {
  private readonly logger = new Logger(OfferManagerService.name);

  private activeOffers: Record<string, ActiveOffer> = {};
  /** R9: one queue walk per driver at a time; a second request re-runs after. */
  private readonly advancing = new Set<string>();
  private readonly advanceAgain = new Map<string, string>();
  private readonly offersSentOnSocket = new Map<string, Set<string>>();

  constructor(
    private readonly driverQueue: DriverQueueService,
    private readonly connectionManager: ConnectionManagerService,
    private readonly driverState: DriverStateService,
    private readonly rejectionCooldown: TripRejectionCooldownService,
    private readonly backendApi: BackendApiService,
    private readonly tripEventEmitter: TripEventEmitterService,
  ) {}

  private describeIneligibleTrip(status: number): string {
    return OFFER_INELIGIBLE_REASONS[status] ?? `status ${status}`;
  }

  /**
   * Validates whether a queued trip can still be offered.
   * - status 1 (REQUESTED) → offer
   * - known terminal statuses → remove and skip
   * - null/unknown (lookup failure) → still offer (trip was queued by notify-new-trip)
   */
  private async validateTripForOffer(
    tripId: TripId,
  ): Promise<TripOfferValidation> {
    try {
      const status = await this.backendApi.fetchTripStatus(tripId);

      if (status === TRIP_STATUS.REQUESTED) {
        return { ok: true };
      }

      if (status === null) {
        this.logger.warn(
          `[DriverQueue] Trip ${tripId} status unknown — keeping in queue and offering (lookup failed or unparseable)`,
        );
        return {
          ok: true,
          reason: 'status unknown — offering optimistically',
        };
      }

      if (TERMINAL_OFFER_STATUSES.has(status)) {
        return {
          ok: false,
          reason: this.describeIneligibleTrip(status),
          remove: true,
        };
      }

      // Unexpected non-terminal status — do not destroy the queue entry.
      this.logger.warn(
        `[DriverQueue] Trip ${tripId} has unexpected status ${status} — keeping in queue and offering`,
      );
      return {
        ok: true,
        reason: `unexpected status ${status} — offering`,
      };
    } catch (error) {
      this.logger.warn(
        `[DriverQueue] Trip ${tripId} validation threw: ${(error as Error).message} — keeping in queue and offering`,
      );
      return {
        ok: true,
        reason: 'validation error — offering optimistically',
      };
    }
  }

  private markOfferSentOnSocket(socketId: string, tripId: TripId): void {
    const key = tripIdKey(tripId);
    const sent = this.offersSentOnSocket.get(socketId) ?? new Set<string>();
    sent.add(key);
    this.offersSentOnSocket.set(socketId, sent);
  }

  hasOfferSentOnSocket(socketId: string, tripId: TripId): boolean {
    return (
      this.offersSentOnSocket.get(socketId)?.has(tripIdKey(tripId)) ?? false
    );
  }

  clearSocketOfferTracking(socketId: string): void {
    this.offersSentOnSocket.delete(socketId);
  }

  /** driver:trip -> when an offer push was last sent (see OFFER_PUSH_DEDUPE_MS). */
  private readonly offerPushSentAt = new Map<string, number>();

  /**
   * PHP itself pushes to a driver reported 'disconnected' in the
   * /notify-new-trip reply, so Nest sends none for that offer window.
   */
  markPushedByPhp(driverId: string | number, tripId: TripId): void {
    this.offerPushSentAt.set(
      `${String(driverId)}:${tripIdKey(tripId)}`,
      Date.now() - OFFER_PUSH_DEDUPE_MS + SCREEN_TIMER_MS,
    );
  }

  private maybeSendOfferPush(
    driverId: string,
    queueEntry: QueueEntry,
    now: number,
    bgTimeLeft: number,
  ): void {
    for (const [key, at] of this.offerPushSentAt) {
      if (now - at > OFFER_PUSH_DEDUPE_MS) {
        this.offerPushSentAt.delete(key);
      }
    }
    const key = `${driverId}:${tripIdKey(queueEntry.tripId)}`;
    if (this.offerPushSentAt.has(key)) {
      return;
    }
    this.offerPushSentAt.set(key, now);
    const screenMs = Math.min(SCREEN_TIMER_MS, bgTimeLeft);
    if (typeof this.backendApi.sendTripOfferPush !== 'function') {
      return;
    }
    void this.backendApi
      .sendTripOfferPush({
        driverId,
        tripId: queueEntry.tripId,
        screenTimeout: Math.ceil(screenMs / 1000),
        offerExpiresAt: now + screenMs,
        serverNow: now,
      })
      .catch((error: Error) => {
        this.logger.warn(
          `[offer-push] driver ${driverId} trip ${tripIdKey(queueEntry.tripId)} threw: ${error.message}`,
        );
      });
  }

  private emitIncomingTrip(
    io: Server,
    driverId: string,
    queueEntry: QueueEntry,
    options?: { socketId?: string; freshWindow?: boolean },
  ): boolean {
    const now = Date.now();
    const bgTimeLeft = queueEntry.bgExpireAt - now;

    if (bgTimeLeft <= 0) {
      return false;
    }

    const socketId =
      options?.socketId ?? this.connectionManager.getDriverSocketId(driverId);
    if (!socketId) {
      this.logger.debug(
        `Driver ${driverId} is offline, skipping offer for now`,
      );
      // The trip stays queued for the driver; a push wakes a phone whose
      // socket died (screen off, app swiped away) so it can reconnect.
      this.maybeSendOfferPush(driverId, queueEntry, now, bgTimeLeft);
      return false;
    }

    // R8: every emit used to restart a full 60 s window. Re-sends (reconnect,
    // socket flap) now keep the window the driver was first given; only a
    // first offer or a fare raise (freshWindow) opens a new one.
    const existingLeft =
      queueEntry.offerExpiresAt !== undefined
        ? queueEntry.offerExpiresAt - now
        : null;
    const effectiveScreenMs =
      !options?.freshWindow && existingLeft !== null && existingLeft > 0
        ? Math.min(existingLeft, bgTimeLeft)
        : Math.min(SCREEN_TIMER_MS, bgTimeLeft);
    queueEntry.offerExpiresAt = now + effectiveScreenMs;

    this.clearOffer(driverId);

    const screenTimerId = setTimeout(() => {
      this.onScreenTimeout(io, driverId);
    }, effectiveScreenMs);

    this.activeOffers[driverId] = {
      tripId: queueEntry.tripId,
      screenTimerId,
    };

    this.markOfferSentOnSocket(socketId, queueEntry.tripId);

    const payload = {
      tripId: queueEntry.tripId,
      screenTimeout: Math.ceil(effectiveScreenMs / 1000),
      // Absolute end of the window plus the server clock, so apps can count
      // down correctly despite their own clock offset (added in Phase 4).
      offerExpiresAt: queueEntry.offerExpiresAt,
      serverNow: now,
    };

    this.logger.log(
      `Emitting ${EVENTS.INCOMING_TRIP} to driver ${driverId} (socket ${socketId}): ${JSON.stringify(payload)}`,
    );
    io.to(socketId).emit(EVENTS.INCOMING_TRIP, payload);

    this.driverQueue.logQueueState(
      driverId,
      `Active offer → Trip ${queueEntry.tripId} (screen: ${Math.ceil(effectiveScreenMs / 1000)}s)`,
    );

    return true;
  }

  /**
   * Walks the driver's queue sequentially, skipping only known-invalid entries,
   * and presents exactly one INCOMING_TRIP when a valid candidate is found.
   * One failed lookup or invalid trip must never abandon the rest of the queue.
   */
  async advanceToNextOffer(
    io: Server,
    driverId: string | number,
    trigger: string,
  ): Promise<void> {
    const id = String(driverId);
    if (this.advancing.has(id)) {
      this.advanceAgain.set(id, trigger);
      this.logger.debug(
        `[DriverQueue] Driver ${id} — ${trigger}: queue walk already running, will re-run after`,
      );
      return;
    }
    this.advancing.add(id);
    try {
      await this.walkQueue(io, id, trigger);
    } finally {
      this.advancing.delete(id);
      const again = this.advanceAgain.get(id);
      if (again !== undefined) {
        this.advanceAgain.delete(id);
        void this.advanceToNextOffer(io, id, `${again} (re-run)`);
      }
    }
  }

  private async walkQueue(
    io: Server,
    id: string,
    trigger: string,
  ): Promise<void> {
    if (!this.driverState.canReceiveOffers(id)) {
      this.logger.debug(
        `[DriverQueue] Driver ${id} — ${trigger}: cannot receive offers`,
      );
      return;
    }

    if (this.activeOffers[id]) {
      this.logger.debug(
        `[DriverQueue] Driver ${id} — ${trigger}: active offer already showing`,
      );
      return;
    }

    const initialQueue = this.driverQueue.getQueueTripIds(id);
    this.logger.log(
      `[DriverQueue]\nProcessing queue for Driver ${id} (${trigger})\n\nCurrent queue:\n${initialQueue.join('\n') || '(empty)'}`,
    );

    // Bound iterations by initial size + a small buffer so deferrals cannot spin forever.
    const maxAttempts = Math.max(initialQueue.length * 2, 1);
    let attempts = 0;

    while (attempts < maxAttempts) {
      attempts += 1;

      try {
        const nextTrip = this.driverQueue.getNextTrip(id);
        if (!nextTrip) {
          this.driverQueue.logQueueState(id, `${trigger}: queue empty`);
          return;
        }

        this.logger.log(
          `[DriverQueue] Driver ${id}\nProcessing next trip...\nTrip ${nextTrip.tripId}`,
        );

        if (nextTrip.bgExpireAt <= Date.now()) {
          this.driverQueue.removeTripFromDriver(id, nextTrip.tripId);
          this.logger.log(
            `[DriverQueue] Driver ${id}\nTrip ${nextTrip.tripId}\nBackground timer expired\n\nRemoving from queue...`,
          );
          continue;
        }

        if (this.rejectionCooldown.isHidden(id, nextTrip.tripId)) {
          this.logger.log(
            `[DriverQueue] Driver ${id}\nTrip ${nextTrip.tripId}\nRejection cooldown active — deferring`,
          );
          this.driverQueue.deferFrontTrip(id);
          continue;
        }

        const validation = await this.validateTripForOffer(nextTrip.tripId);
        if (!validation.ok) {
          if (validation.remove) {
            this.driverQueue.removeTripFromDriver(id, nextTrip.tripId);
            const nextIds = this.driverQueue.getQueueTripIds(id);
            this.logger.log(
              `[DriverQueue] Driver ${id}\nTrip ${nextTrip.tripId}\n${validation.reason}\n\nRemoving from queue...\n\nNext Trip:\n${nextIds[0] ?? '(none)'}`,
            );
          } else {
            this.logger.log(
              `[DriverQueue] Driver ${id}\nTrip ${nextTrip.tripId}\n${validation.reason} — deferring`,
            );
            this.driverQueue.deferFrontTrip(id);
          }
          continue;
        }

        if (validation.reason) {
          this.logger.log(
            `[DriverQueue] Driver ${id}\nTrip ${nextTrip.tripId}\n${validation.reason}`,
          );
        }

        // The trip lookup above awaited PHP; things may have changed since.
        if (this.activeOffers[id] || !this.driverState.canReceiveOffers(id)) {
          return;
        }
        if (!this.driverQueue.hasTripInQueue(id, nextTrip.tripId)) {
          continue;
        }

        const socketId = this.connectionManager.getDriverSocketId(id);
        if (!socketId) {
          this.logger.debug(
            `[DriverQueue] Driver ${id} — ${trigger}: offline, queue preserved`,
          );
          // Valid trip but no socket: wake the phone (once per driver+trip).
          const now = Date.now();
          this.maybeSendOfferPush(id, nextTrip, now, nextTrip.bgExpireAt - now);
          return;
        }

        this.logger.log(
          `[DriverQueue] Driver ${id}\nTrip ${nextTrip.tripId}\nValid\n\nCreating active offer...\nStarting timer...\nEmitting ${EVENTS.INCOMING_TRIP}`,
        );

        if (this.emitIncomingTrip(io, id, nextTrip, { socketId })) {
          return;
        }

        this.logger.warn(
          `[DriverQueue] Driver ${id}\nTrip ${nextTrip.tripId} emit failed — removing and continuing`,
        );
        this.driverQueue.removeTripFromDriver(id, nextTrip.tripId);
      } catch (error) {
        this.logger.error(
          `[DriverQueue] Driver ${id} — error while processing queue entry: ${(error as Error).message}`,
          (error as Error).stack,
        );
        // Skip the front entry so one bad trip cannot stall the whole queue.
        const stuck = this.driverQueue.getNextTrip(id);
        if (stuck) {
          this.driverQueue.deferFrontTrip(id);
        }
      }
    }

    this.driverQueue.logQueueState(id, `${trigger}: no valid offers remaining`);
  }

  offerNextTrip(io: Server, driverId: string | number): void {
    void this.advanceToNextOffer(io, driverId, 'offer-next');
  }

  scheduleNextOffer(
    io: Server,
    driverId: string | number,
    trigger: string,
  ): void {
    setTimeout(() => {
      void this.advanceToNextOffer(io, driverId, trigger);
    }, ROTATION_GAP_MS);
  }

  async recoverPendingOffersOnRegister(
    io: Server,
    driverId: string | number,
    socketId: string,
  ): Promise<void> {
    const id = String(driverId);
    this.logger.log(`[driver-recovery] Driver ${id} connected`);

    if (!this.driverState.canReceiveOffers(id)) {
      this.logger.log(
        `[driver-recovery] Driver ${id} cannot receive offers — skipping recovery`,
      );
      return;
    }

    const queueSize = this.driverQueue.getQueueSize(id);
    if (queueSize === 0) {
      this.logger.log(`[driver-recovery] No queued offers`);
      this.logger.log(`[driver-recovery] Recovery complete`);
      return;
    }

    this.logger.log(`[driver-recovery] Found ${queueSize} queued offer(s)`);
    this.driverQueue.logQueueState(id, 'Reconnect — restoring queue');

    const active = this.activeOffers[id];
    if (active) {
      if (this.hasOfferSentOnSocket(socketId, active.tripId)) {
        this.logger.log(
          `[driver-recovery] Trip ${active.tripId} already active on this connection — skipping`,
        );
        this.logger.log(`[driver-recovery] Recovery complete`);
        return;
      }
      // R10: the offer was showing on the old socket (flap before the old one
      // was seen as dead); send it to the new socket with the same window.
      const entry = this.driverQueue.getQueueEntry(id, active.tripId);
      if (entry && this.emitIncomingTrip(io, id, entry, { socketId })) {
        this.logger.log(
          `[driver-recovery] Re-sent active trip ${active.tripId} to new socket ${socketId}`,
        );
        this.logger.log(`[driver-recovery] Recovery complete`);
        return;
      }
      this.clearOffer(id);
    }

    await this.advanceToNextOffer(io, id, 'reconnect-recovery');
    this.logger.log(`[driver-recovery] Recovery complete`);
  }

  private onScreenTimeout(io: Server, driverId: string | number) {
    const id = String(driverId);
    const offer = this.activeOffers[id];
    if (!offer) return;

    if (this.driverState.isAssigneeForTrip(id, offer.tripId)) {
      this.logger.log(
        `Skipping ${EVENTS.INCOMING_TRIP_EXPIRED} — driver ${id} is assignee for trip ${offer.tripId}`,
      );
      delete this.activeOffers[id];
      return;
    }

    this.logger.log(
      `Screen timer expired for driver ${id} on trip ${offer.tripId}`,
    );

    const socketId = this.connectionManager.getDriverSocketId(id);
    if (socketId && this.driverState.canReceiveOffers(id)) {
      io.to(socketId).emit(EVENTS.INCOMING_TRIP_EXPIRED, {
        tripId: offer.tripId,
      });
    }

    // R4: a single driver's 60 s window ending is not a trip timeout. It used to
    // go to the trip ROOM (customer saw "timeout" while the search went on) and
    // emitToTripRoom also joined this unassigned driver to the customer's room.
    // The driver is told through INCOMING_TRIP_EXPIRED above.

    delete this.activeOffers[id];
    // R16: remove the trip that expired, not whatever is at the queue front.
    this.driverQueue.removeTripFromDriver(id, offer.tripId);
    // An ignored offer comes back after the same growing cooldown as a
    // decline (30 s, 60 s, 110 s ...) while the trip is still searching.
    // The app used to trigger this by sending TRIP_REJECTED offer_timeout;
    // the server now does it itself so it no longer depends on the phone.
    this.rejectionCooldown.recordRejection(id, offer.tripId, 'offer_timeout');

    if (this.driverState.canReceiveOffers(id)) {
      this.scheduleNextOffer(io, id, 'screen-timeout');
    }
  }

  clearOffer(driverId: string | number) {
    const id = String(driverId);
    const offer = this.activeOffers[id];
    if (!offer) return;

    clearTimeout(offer.screenTimerId);
    delete this.activeOffers[id];
    this.logger.debug(`Offer cleared for driver ${id}`);
  }

  getOffer(driverId: string | number): ActiveOffer | null {
    return this.activeOffers[String(driverId)] || null;
  }

  hasOffer(driverId: string | number): boolean {
    return !!this.activeOffers[String(driverId)];
  }

  getDriverIdsWithActiveOfferForTrip(tripId: TripId): string[] {
    return Object.keys(this.activeOffers).filter((driverId) =>
      tripIdsEqual(this.activeOffers[driverId].tripId, tripId),
    );
  }

  /**
   * Re-emits INCOMING_TRIP to drivers currently viewing this trip,
   * without mutating their queue entry or background timer.
   */
  reemitActiveOffersForTrip(io: Server, tripId: TripId): void {
    for (const driverId of this.getDriverIdsWithActiveOfferForTrip(tripId)) {
      if (!this.driverState.canReceiveOffers(driverId)) {
        continue;
      }
      const entry = this.driverQueue.getQueueEntry(driverId, tripId);
      if (!entry) {
        continue;
      }
      this.logger.log(
        `[UPDATE_FARE]\nDriver:\n${driverId}\n\nActive offer for trip ${tripId}\n\nRe-emitting INCOMING_TRIP`,
      );
      this.emitIncomingTrip(io, driverId, entry, { freshWindow: true });
    }
  }

  /**
   * Queue / re-offer a trip after fare update redispath.
   * Existing queue entries are left untouched (no duplicates, no timer changes).
   * Drivers not yet queued are added and offered if eligible.
   */
  async dispatchTripToDriver(
    io: Server,
    driverId: string | number,
    tripId: TripId,
    options?: { context?: string },
  ): Promise<'added' | 'exists' | 'skipped'> {
    const id = String(driverId);
    const context = options?.context ?? 'dispatch';

    if (!this.driverState.canReceiveOffers(id)) {
      this.logger.log(`[${context}] Skipping driver ${id} — on active trip`);
      return 'skipped';
    }

    if (this.rejectionCooldown.isHidden(id, tripId)) {
      this.logger.log(
        `[${context}] Skipping driver ${id} — trip ${tripId} in rejection cooldown`,
      );
      return 'skipped';
    }

    const result = this.driverQueue.ensureTripInQueue(id, tripId);

    if (result === 'exists') {
      this.logger.log(
        `[${context}]\nDriver:\n${id}\n\nTrip already queued\n\nLeaving existing entry unchanged`,
      );

      // R8/F10: no re-emit here. UPDATE_FARE already re-sent the offer via
      // reemitActiveOffersForTrip, and this ran right after it (two
      // INCOMING_TRIP in the same ms); PHP's notify on a fare raise was a third.
      return 'exists';
    }

    this.logger.log(
      `[${context}]\nDriver:\n${id}\n\nAdded back after fare update`,
    );

    if (!this.activeOffers[id]) {
      await this.advanceToNextOffer(io, id, context);
    }

    return 'added';
  }

  clearAllOffersForTrip(
    io: Server,
    tripId: TripId,
    assigneeDriverId?: string | number,
  ) {
    const affectedDrivers: string[] = [];

    for (const driverId of Object.keys(this.activeOffers)) {
      if (!tripIdsEqual(this.activeOffers[driverId].tripId, tripId)) {
        continue;
      }

      if (
        assigneeDriverId !== undefined &&
        String(driverId) === String(assigneeDriverId)
      ) {
        this.clearOffer(driverId);
        continue;
      }

      this.clearOffer(driverId);
      affectedDrivers.push(driverId);
    }

    const queuedDrivers = this.driverQueue.removeTripFromAllDrivers(tripId);

    const driversToAdvance = new Set([...affectedDrivers, ...queuedDrivers]);

    if (driversToAdvance.size > 0) {
      this.logger.log(
        `Cleared trip ${tripId} from ${driversToAdvance.size} driver(s) — advancing queues`,
      );

      driversToAdvance.forEach((id) => {
        if (
          assigneeDriverId !== undefined &&
          String(id) === String(assigneeDriverId)
        ) {
          return;
        }
        if (this.driverState.canReceiveOffers(id)) {
          this.scheduleNextOffer(io, id, 'trip-taken-by-other');
        }
      });
    }
  }

  handleReject(io: Server, driverId: string | number, tripId?: TripId) {
    const id = String(driverId);

    if (!this.driverState.canReceiveOffers(id)) {
      this.logger.log(
        `Ignoring reject for driver ${id} — driver is past offer stage`,
      );
      this.clearOffer(id);
      return;
    }

    const offer = this.activeOffers[id];
    const rejectedTripId = tripId ?? offer?.tripId;

    if (!rejectedTripId) {
      return;
    }

    this.clearOffer(id);

    if (this.driverQueue.hasTripInQueue(id, rejectedTripId)) {
      this.driverQueue.removeTripFromDriver(id, rejectedTripId);
    }

    const nextTrip = this.driverQueue.getNextTrip(id);
    this.logger.log(
      `[DriverQueue] Driver ${id}\nRejected Trip ${rejectedTripId}\n\nNext Trip:\n${nextTrip?.tripId ?? '(none)'}`,
    );

    this.scheduleNextOffer(io, id, 'reject');
  }

  handleAccept(
    driverId: string | number,
    tripId: TripId,
  ): { valid: boolean; tripId: TripId | null } {
    const id = String(driverId);
    const offer = this.activeOffers[id];
    const activeOfferValid = !!offer && tripIdsEqual(offer.tripId, tripId);
    const inQueue = this.driverQueue.hasTripInQueue(id, tripId);

    if (!activeOfferValid && !inQueue) {
      this.logger.warn(
        `Driver ${id} tried to accept trip ${tripId} — not in active offer or queue`,
      );
      return { valid: false, tripId: null };
    }

    this.logger.log(`Driver ${id} accepted trip ${tripId}`);
    this.clearOffer(id);
    // R13: the rest of the queue is cleared only once PHP confirms the accept
    // (confirmAccept). Clearing it here lost the driver's other offers
    // whenever PHP refused or the driver lost the race.

    return { valid: true, tripId };
  }

  /** Called after PHP confirmed this driver's accept. */
  confirmAccept(driverId: string | number, tripId: TripId): void {
    this.driverQueue.clearDriverQueue(
      String(driverId),
      `Accepted Trip ${tripId}\n\nClearing remaining queue`,
    );
  }

  cleanupDriver(driverId: string | number) {
    const id = String(driverId);
    if (!this.driverState.isReconnecting(id)) {
      this.logger.debug(
        `Skipping grace cleanup for driver ${id} — no longer reconnecting`,
      );
      return;
    }

    this.clearOffer(id);
    this.driverState.setOffline(id);
    this.logger.log(
      `Driver ${id} marked offline (queue preserved: ${this.driverQueue.getQueueSize(id)} trip(s))`,
    );
  }

  onDriverDisconnect(driverId: string | number) {
    const id = String(driverId);
    this.clearOffer(id);
    this.driverState.setReconnecting(id);
    this.logger.log(
      `Driver ${id} disconnected — offer timer cleared, queue preserved (size: ${this.driverQueue.getQueueSize(id)})`,
    );
  }

  onDriverDisconnectDuringActiveTrip(driverId: string | number) {
    this.clearOffer(driverId);
    this.logger.log(
      `Driver ${driverId} disconnected during active trip — on_trip state preserved`,
    );
  }
}
