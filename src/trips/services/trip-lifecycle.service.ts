import { Injectable, Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { TRIP_STATUS } from '../../config/app.config';
import { ConnectionManagerService } from './connection-manager.service';
import { TripParticipantsService } from './trip-participants.service';
import { LocationCacheService } from './location-cache.service';
import { OfferManagerService } from './offer-manager.service';
import { TripEventEmitterService } from './trip-event-emitter.service';
import { BackendApiService, BackendRejection } from './backend-api.service';
import { DriverStateService } from './driver-state.service';
import { TripLifecycleLockService } from './trip-lifecycle-lock.service';
import { PendingTerminalService } from './pending-terminal.service';
import { DriverDisconnectTrackerService } from './driver-disconnect-tracker.service';
import { TripAcceptanceCacheService } from './trip-acceptance-cache.service';
import { TripRejectionCooldownService } from './trip-rejection-cooldown.service';
import { TripRequestTimeoutService } from './trip-request-timeout.service';
import { EVENTS } from '../../config/events.constant';
import { TripId } from '../utils/trip-id.util';
import {
  TERMINAL_TRIP_STATUSES,
  TripStatusRegistryService,
} from './trip-status-registry.service';

export interface SocketAck {
  ok: boolean;
  message?: string;
  duplicate?: boolean;
  retryComplete?: boolean;
  tripId?: TripId;
  /** PHP's refusal (only when the backend said no): e.g. TOO_FAR. */
  errorCode?: string;
  backendMessage?: string;
  distanceMeters?: number;
  maxDistanceMeters?: number;
  backendStatus?: number;
  /** Set when another driver holds the trip. Older apps ignore it. */
  code?: 'TRIP_TAKEN';
  /** Trip status, when a request found the trip already there or ended. */
  status?: number;
}

const STATUS_TEXT: Record<number, string> = {
  1: 'still searching',
  2: 'already accepted',
  3: 'revoked',
  4: 'already started',
  5: 'already completed',
  6: 'cancelled by the customer',
  7: 'cancelled by the driver',
  8: 'expired (no driver found)',
};

const ACCEPT_LOOKUP_TIMEOUT_MS = 3000;

function describeStatus(status: number | null): string {
  return status === null
    ? 'unknown'
    : (STATUS_TEXT[status] ?? `status ${status}`);
}

/** The PHP refusal details an ack carries next to the unchanged generic message. */
export function rejectionAckFields(
  rejection?: BackendRejection,
): Partial<SocketAck> {
  if (!rejection) return {};
  return {
    ...(rejection.errorCode !== undefined && {
      errorCode: rejection.errorCode,
    }),
    ...(rejection.message !== undefined && {
      backendMessage: rejection.message,
    }),
    ...(rejection.distanceMeters !== undefined && {
      distanceMeters: rejection.distanceMeters,
    }),
    ...(rejection.maxDistanceMeters !== undefined && {
      maxDistanceMeters: rejection.maxDistanceMeters,
    }),
    ...(rejection.httpStatus !== undefined && {
      backendStatus: rejection.httpStatus,
    }),
  };
}

/** How long a second accept waits for the first one (80 x 100ms = 8s). */
const ACCEPT_LOCK_ATTEMPTS = 80;
const ACCEPT_LOCK_RETRY_MS = 100;

@Injectable()
export class TripLifecycleService {
  private readonly logger = new Logger(TripLifecycleService.name);

  constructor(
    private readonly connectionManager: ConnectionManagerService,
    private readonly tripParticipants: TripParticipantsService,
    private readonly locationCache: LocationCacheService,
    private readonly offerManager: OfferManagerService,
    private readonly tripEventEmitter: TripEventEmitterService,
    private readonly backendApi: BackendApiService,
    private readonly driverState: DriverStateService,
    private readonly lifecycleLock: TripLifecycleLockService,
    private readonly pendingTerminal: PendingTerminalService,
    private readonly disconnectTracker: DriverDisconnectTrackerService,
    private readonly acceptanceCache: TripAcceptanceCacheService,
    private readonly rejectionCooldown: TripRejectionCooldownService,
    private readonly tripRequestTimeout: TripRequestTimeoutService,
    private readonly statusRegistry: TripStatusRegistryService,
  ) {}

  private rejectIfTerminal(tripId: TripId, context: string): SocketAck | null {
    if (!this.tripRequestTimeout.isTerminal(tripId)) {
      return null;
    }
    this.logger.log(
      `[${context}] Trip ${tripId} is terminal (status 8) — ignoring lifecycle event`,
    );
    return { ok: true, duplicate: true, tripId };
  }

  validateDriverTripRoom(
    client: Socket,
    tripId: TripId,
    driverId: string,
  ): SocketAck | null {
    const room = this.connectionManager.tripRoom(tripId);
    if (!client.rooms.has(room)) {
      return { ok: false, message: 'Driver not in trip room' };
    }

    const participants = this.tripParticipants.get(tripId);
    if (
      participants?.driverId &&
      String(participants.driverId) !== String(driverId)
    ) {
      return { ok: false, message: 'Driver not assigned to this trip' };
    }

    return null;
  }

  validateUserTripRoom(
    client: Socket,
    tripId: TripId,
    userId: string | number,
  ): SocketAck | null {
    const room = this.connectionManager.tripRoom(tripId);
    if (!client.rooms.has(room)) {
      return { ok: false, message: 'User not in trip room' };
    }

    const participants = this.tripParticipants.get(tripId);
    if (
      participants?.userId &&
      String(participants.userId) !== String(userId)
    ) {
      return { ok: false, message: 'User not assigned to this trip' };
    }

    return null;
  }

  cleanupTerminalTrip(io: Server, tripId: TripId): void {
    this.locationCache.clear(tripId);
    this.tripParticipants.clear(tripId);
    this.connectionManager.leaveTripRoom(io, tripId);
  }

  /**
   * Releases the assignee driver and clears all in-memory trip state.
   * Resolves the driver from trip participants when not supplied explicitly.
   */
  private finalizeTerminalTrip(
    io: Server,
    tripId: TripId,
    driverId?: string | number,
  ): void {
    const assigneeDriverId =
      driverId ??
      this.tripParticipants.get(tripId)?.driverId ??
      this.driverState.findDriverOnTrip(tripId) ??
      undefined;

    if (assigneeDriverId) {
      this.driverState.setOnline(assigneeDriverId);
      this.disconnectTracker.clearDisconnectFlag(assigneeDriverId);
    }

    this.rejectionCooldown.clearAllForTrip(tripId);
    this.acceptanceCache.clear(tripId);
    this.cleanupTerminalTrip(io, tripId);
  }

  /**
   * The lookup also returns finished trips. "Further along" only counts while
   * the trip is still live; a finished trip counts only for the same status.
   * Otherwise send the PATCH and let PHP refuse it, so an app never gets a
   * success for a completed, cancelled or expired trip it did not finish.
   */
  private isAlreadyApplied(
    currentStatus: number | null,
    targetStatus: number,
  ): boolean {
    if (currentStatus === null) {
      return false;
    }
    return (
      currentStatus === targetStatus ||
      (currentStatus <= TRIP_STATUS.STARTED && currentStatus > targetStatus)
    );
  }

  /** PATCH to PHP while REST callbacks for the same status are held back. */
  private async holdingCallbacks<T>(
    tripId: TripId,
    status: number,
    write: () => Promise<T>,
  ): Promise<T> {
    this.statusRegistry.beginLocalWrite(tripId, status);
    try {
      return await write();
    } finally {
      this.statusRegistry.endLocalWrite(tripId, status);
    }
  }

  async processDriverLifecycle(
    io: Server,
    client: Socket,
    params: {
      event: string;
      status: number;
      tripId: TripId;
      driverId: string;
      broadcastPayload: Record<string, unknown>;
      context: string;
      terminal?: boolean;
      clearOffers?: boolean;
      reason?: string;
      vehicleNo?: string;
      driversFeedback?: string;
      usersRating?: number;
      lat?: string;
      lng?: string;
      otp?: string;
    },
  ): Promise<SocketAck> {
    const terminal = this.rejectIfTerminal(params.tripId, params.context);
    if (terminal) {
      return terminal;
    }

    const roomError = this.validateDriverTripRoom(
      client,
      params.tripId,
      params.driverId,
    );
    if (roomError) {
      this.logger.warn(
        `[${params.context}] Validation failed for driver ${params.driverId} trip ${params.tripId}: ${roomError.message}`,
      );
      return roomError;
    }

    if (!this.lifecycleLock.tryAcquire(params.tripId)) {
      return { ok: false, message: 'Processing' };
    }

    try {
      const current = await this.backendApi.fetchTripStatus(params.tripId);
      if (this.isAlreadyApplied(current, params.status)) {
        this.logger.log(
          `[${params.context}] ${params.event} ignored trip ${params.tripId} — already applied (status ${current})`,
        );
        return { ok: true, duplicate: true, tripId: params.tripId };
      }

      this.logger.log(
        `[${params.context}] PATCH status ${params.status} for trip ${params.tripId} driver ${params.driverId}`,
      );

      const { ok: updated, rejection } = await this.holdingCallbacks(
        params.tripId,
        params.status,
        () =>
          this.backendApi.updateTripStatusDetailed({
            tripId: params.tripId,
            status: params.status,
            driverId: params.driverId,
            reason: params.reason,
            vehicleNo:
              params.vehicleNo ??
              this.driverState.getVehicleNo(params.driverId),
            driversFeedback: params.driversFeedback,
            usersRating: params.usersRating,
            lat: params.lat,
            lng: params.lng,
            otp: params.otp,
          }),
      );

      if (!updated) {
        // A refusal that names its reason (e.g. TOO_FAR) is final: nothing may
        // have been applied, so there is no "unknown outcome" to guard against,
        // and blocking a reconnect would keep the driver out of the trip room
        // while they move closer.
        if (params.terminal && !rejection?.errorCode) {
          this.pendingTerminal.recordAttempt(
            params.driverId,
            params.tripId,
            params.status,
          );
        }

        this.logger.warn(
          `[${params.context}] Backend rejected status ${params.status} for trip ${params.tripId} — ${params.event} will NOT be broadcast`,
        );

        return {
          ok: false,
          // Old apps match on this text, so it stays. The PHP reason travels
          // in the extra fields below.
          message: 'Backend rejected status update',
          retryComplete: params.terminal === true,
          tripId: params.tripId,
          ...rejectionAckFields(rejection),
        };
      }

      this.pendingTerminal.clearAttempt(params.driverId, params.tripId);
      this.disconnectTracker.clearDisconnectFlag(params.driverId);
      this.tripParticipants.setDriver(params.tripId, params.driverId);

      this.statusRegistry.recordBroadcast(params.tripId, params.status);
      this.tripEventEmitter.emitToTripRoom(
        io,
        params.tripId,
        params.event,
        params.broadcastPayload,
        params.context,
        { driverId: params.driverId },
      );

      if (params.clearOffers) {
        this.offerManager.clearAllOffersForTrip(
          io,
          params.tripId,
          params.driverId,
        );
      }

      if (params.terminal) {
        this.finalizeTerminalTrip(io, params.tripId, params.driverId);
        this.logger.log(
          `[${params.context}] Terminal cleanup complete for trip ${params.tripId}`,
        );
      }

      this.logger.log(
        `[${params.context}] ${params.event} complete | ${this.tripEventEmitter.getRoomDebugInfo(io, params.tripId)}`,
      );

      return { ok: true, tripId: params.tripId };
    } finally {
      this.lifecycleLock.release(params.tripId);
    }
  }

  /** Waits for the per-trip lock (bounded by the backend call it is held for). */
  private async acquireWhenFree(tripId: TripId): Promise<boolean> {
    for (let attempt = 0; attempt < ACCEPT_LOCK_ATTEMPTS; attempt++) {
      if (this.lifecycleLock.tryAcquire(tripId)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, ACCEPT_LOCK_RETRY_MS));
    }
    return false;
  }

  async processAcceptLifecycle(
    io: Server,
    client: Socket,
    params: {
      tripId: TripId;
      driverId: string;
      vehicleNo?: string;
      broadcastPayload: Record<string, unknown>;
      context: string;
    },
  ): Promise<SocketAck> {
    const terminal = this.rejectIfTerminal(params.tripId, params.context);
    if (terminal) {
      return terminal;
    }

    // Two drivers can tap accept at almost the same moment. Wait for the first
    // one to finish so the second gets the real outcome, not a "Processing".
    if (!(await this.acquireWhenFree(params.tripId))) {
      return { ok: false, message: 'Processing' };
    }

    try {
      // R6: the trip's own driver decides who a repeat accept belongs to, so
      // a losing driver is never told ok. The app waits ~8 s in total, hence
      // the short lookup.
      const snapshot = await this.backendApi.fetchTripSnapshot(params.tripId, {
        timeoutMs: ACCEPT_LOOKUP_TIMEOUT_MS,
      });
      if (this.isAlreadyApplied(snapshot.status, TRIP_STATUS.ACCEPTED)) {
        this.logger.log(
          `[${params.context}] TRIP_ACCEPTED ignored trip ${params.tripId} — already accepted`,
        );
        const winner =
          snapshot.driverId ??
          this.acceptanceCache.get(params.tripId)?.driverId;
        if (winner && String(winner) !== String(params.driverId)) {
          return {
            ok: false,
            message: 'Trip already accepted by another driver',
            code: 'TRIP_TAKEN',
          };
        }
        this.acceptanceCache.set({
          tripId: params.tripId,
          driverId: params.driverId,
          vehicleNo: params.vehicleNo,
        });
        return { ok: true, duplicate: true, tripId: params.tripId };
      }

      const updated = await this.holdingCallbacks(
        params.tripId,
        TRIP_STATUS.ACCEPTED,
        () =>
          this.backendApi.updateTripStatus({
            tripId: params.tripId,
            status: TRIP_STATUS.ACCEPTED,
            driverId: params.driverId,
            vehicleNo: params.vehicleNo,
          }),
      );

      if (!updated) {
        // Shown to the driver as is, so no server wording. Only say the trip
        // is gone when it is; a server error is worth another try.
        // The status read just before the PATCH is still cached: read it again.
        this.backendApi.invalidateTripCache(params.tripId);
        const status = await this.backendApi.fetchTripStatus(params.tripId);
        const gone: number[] = [
          TRIP_STATUS.COMPLETED,
          TRIP_STATUS.CANCELLED_BY_USER,
          TRIP_STATUS.CANCELLED_BY_DRIVER,
          TRIP_STATUS.REQUEST_TIMEOUT,
        ];
        return {
          ok: false,
          message:
            status !== null && gone.includes(status)
              ? 'Trip unavailable. It was cancelled or has expired.'
              : 'Could not accept the trip. Please try again.',
        };
      }

      this.pendingTerminal.clearAttempt(params.driverId, params.tripId);
      this.disconnectTracker.clearDisconnectFlag(params.driverId);
      this.driverState.setOnTrip(
        params.driverId,
        params.tripId,
        params.vehicleNo,
      );
      this.connectionManager.joinSocketToTripRoom(client, params.tripId);
      this.tripParticipants.setDriver(params.tripId, params.driverId);
      this.rejectionCooldown.clearAllForTrip(params.tripId);
      this.acceptanceCache.set({
        tripId: params.tripId,
        driverId: params.driverId,
        vehicleNo: params.vehicleNo,
      });

      this.statusRegistry.recordBroadcast(params.tripId, TRIP_STATUS.ACCEPTED);
      this.tripEventEmitter.emitToTripRoom(
        io,
        params.tripId,
        EVENTS.TRIP_ACCEPTED,
        params.broadcastPayload,
        params.context,
        { driverId: params.driverId },
      );

      return { ok: true, tripId: params.tripId };
    } finally {
      this.lifecycleLock.release(params.tripId);
    }
  }

  async processUserLifecycle(
    io: Server,
    client: Socket,
    params: {
      event: string;
      status: number;
      tripId: TripId;
      userId: string | number;
      broadcastPayload: Record<string, unknown>;
      context: string;
      reason?: string;
    },
  ): Promise<SocketAck> {
    const terminal = this.rejectIfTerminal(params.tripId, params.context);
    if (terminal) {
      return terminal;
    }

    const roomError = this.validateUserTripRoom(
      client,
      params.tripId,
      params.userId,
    );
    if (roomError) {
      this.logger.warn(
        `[${params.context}] Validation failed for user ${params.userId} trip ${params.tripId}: ${roomError.message}`,
      );
      return roomError;
    }

    if (!this.lifecycleLock.tryAcquire(params.tripId)) {
      return { ok: false, message: 'Processing' };
    }

    try {
      const current = await this.backendApi.fetchTripStatus(params.tripId);
      const endedBeforeCancel =
        params.status === TRIP_STATUS.CANCELLED_BY_USER &&
        current !== null &&
        TERMINAL_TRIP_STATUSES.has(current);
      if (endedBeforeCancel || this.isAlreadyApplied(current, params.status)) {
        this.logger.log(
          `[${params.context}] ${params.event} for trip ${params.tripId} — trip already ${describeStatus(current)}, nothing to do`,
        );
        return {
          ok: true,
          duplicate: true,
          tripId: params.tripId,
          status: current ?? undefined,
        };
      }

      this.logger.log(
        `[${params.context}] PATCH status ${params.status} for trip ${params.tripId} user ${params.userId}`,
      );

      const updated = await this.holdingCallbacks(
        params.tripId,
        params.status,
        () =>
          this.backendApi.updateTripStatus({
            tripId: params.tripId,
            status: params.status,
            userId: params.userId,
            reason: params.reason,
          }),
      );

      if (!updated) {
        this.logger.warn(
          `[${params.context}] Backend rejected status ${params.status} for trip ${params.tripId} — ${params.event} will NOT be broadcast`,
        );
        return { ok: false, message: 'Backend rejected status update' };
      }

      this.tripParticipants.setUser(params.tripId, params.userId);
      this.statusRegistry.recordBroadcast(params.tripId, params.status);

      const assigneeDriverId =
        this.tripParticipants.get(params.tripId)?.driverId ??
        this.driverState.findDriverOnTrip(params.tripId) ??
        undefined;

      if (params.event === EVENTS.TRIP_CANCELLED_BY_USER) {
        this.tripEventEmitter.emitTripCancelledByUser(
          io,
          params.tripId,
          params.broadcastPayload,
          params.context,
          {
            userId: params.userId,
            driverId: assigneeDriverId,
            poolDriverIds: this.tripEventEmitter.getTripPoolDriverIds(
              params.tripId,
              this.offerManager.getDriverIdsWithActiveOfferForTrip(
                params.tripId,
              ),
            ),
          },
        );
      } else {
        this.tripEventEmitter.emitToTripRoom(
          io,
          params.tripId,
          params.event,
          params.broadcastPayload,
          params.context,
          { userId: params.userId, driverId: assigneeDriverId },
        );
      }

      this.offerManager.clearAllOffersForTrip(
        io,
        params.tripId,
        assigneeDriverId,
      );
      this.finalizeTerminalTrip(io, params.tripId, assigneeDriverId);

      this.logger.log(
        `[${params.context}] ${params.event} complete | ${this.tripEventEmitter.getRoomDebugInfo(io, params.tripId)}`,
      );

      return { ok: true, tripId: params.tripId };
    } finally {
      this.lifecycleLock.release(params.tripId);
    }
  }
}
