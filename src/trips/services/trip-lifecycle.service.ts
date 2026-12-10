import { Injectable, Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { TRIP_STATUS } from '../../config/app.config';
import { ConnectionManagerService } from './connection-manager.service';
import { TripParticipantsService } from './trip-participants.service';
import { LocationCacheService } from './location-cache.service';
import { OfferManagerService } from './offer-manager.service';
import { TripEventEmitterService } from './trip-event-emitter.service';
import { BackendApiService } from './backend-api.service';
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
  classifyTransition,
  TripStatusRegistryService,
} from './trip-status-registry.service';

export interface SocketAck {
  ok: boolean;
  message?: string;
  duplicate?: boolean;
  retryComplete?: boolean;
  tripId?: TripId;
  /** Machine-readable reason on ok:false (added in Phase 4; older apps ignore it). */
  code?: 'TRIP_TAKEN' | 'TRIP_UNAVAILABLE' | 'TRIP_STATE_CONFLICT';
  /** Trip status PHP reported when the request was refused or was a repeat. */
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
  return status === null ? 'unknown' : (STATUS_TEXT[status] ?? `status ${status}`);
}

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
   * R7: replaces the old `current >= target` check, which let a driver start a
   * trip the customer had cancelled (6 >= 4) and returned ok:true for it.
   */
  private async checkTransition(
    tripId: TripId,
    targetStatus: number,
  ): Promise<{ verdict: 'apply' | 'duplicate' | 'conflict'; current: number | null }> {
    const current = await this.backendApi.fetchTripStatus(tripId);
    return { verdict: classifyTransition(current, targetStatus), current };
  }

  /** PATCH to PHP while REST callbacks for the same status are held back. */
  private async writeStatus(
    params: Parameters<BackendApiService['updateTripStatus']>[0],
  ): Promise<boolean> {
    this.statusRegistry.beginLocalWrite(params.tripId, params.status);
    try {
      return await this.backendApi.updateTripStatus(params);
    } finally {
      this.statusRegistry.endLocalWrite(params.tripId, params.status);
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
      const { verdict, current } = await this.checkTransition(
        params.tripId,
        params.status,
      );
      if (verdict === 'duplicate') {
        this.logger.log(
          `[${params.context}] ${params.event} ignored trip ${params.tripId} — already applied (status ${current})`,
        );
        return { ok: true, duplicate: true, tripId: params.tripId, status: current ?? undefined };
      }
      if (verdict === 'conflict') {
        this.logger.warn(
          `[${params.context}] ${params.event} refused for trip ${params.tripId} — trip is ${describeStatus(current)} (status ${current})`,
        );
        return {
          ok: false,
          message: `Trip is ${describeStatus(current)}`,
          code: 'TRIP_STATE_CONFLICT',
          status: current ?? undefined,
          tripId: params.tripId,
        };
      }

      this.logger.log(
        `[${params.context}] PATCH status ${params.status} for trip ${params.tripId} driver ${params.driverId}`,
      );

      const updated = await this.writeStatus({
        tripId: params.tripId,
        status: params.status,
        driverId: params.driverId,
        reason: params.reason,
        vehicleNo:
          params.vehicleNo ?? this.driverState.getVehicleNo(params.driverId),
        driversFeedback: params.driversFeedback,
        usersRating: params.usersRating,
        lat: params.lat,
        lng: params.lng,
        otp: params.otp,
      });

      if (!updated) {
        if (params.terminal) {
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
          message:
            this.backendApi.takeRefusal?.(params.tripId) ??
            (params.status === TRIP_STATUS.STARTED ||
            params.status === TRIP_STATUS.COMPLETED
              ? 'The server could not update the trip. Please try again.'
              : 'Backend rejected status update'),
          retryComplete: params.terminal === true,
          tripId: params.tripId,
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

    if (!this.lifecycleLock.tryAcquire(params.tripId)) {
      return { ok: false, message: 'Processing' };
    }

    try {
      // Nest already knows who accepted when the accept went through here;
      // only ask PHP otherwise, briefly, since the driver app waits ~8 s in
      // total. If PHP does not answer in time, carry on to the PATCH as before.
      const cached = this.acceptanceCache.get(params.tripId);
      const snapshot = cached
        ? { status: TRIP_STATUS.ACCEPTED as number, driverId: String(cached.driverId), fare: null }
        : await this.backendApi.fetchTripSnapshot(params.tripId, {
            timeoutMs: ACCEPT_LOOKUP_TIMEOUT_MS,
          });
      const current = snapshot.status;

      if (current !== null && current !== TRIP_STATUS.REQUESTED) {
        const known = snapshot.driverId;
        const mine = known !== null && known === String(params.driverId);

        if (mine && (current === TRIP_STATUS.ACCEPTED || current === TRIP_STATUS.STARTED)) {
          this.logger.log(
            `[${params.context}] TRIP_ACCEPTED repeat for trip ${params.tripId} — already this driver's (status ${current})`,
          );
          return { ok: true, duplicate: true, tripId: params.tripId, status: current };
        }

        // R6: a losing accept used to get ok:true duplicate and overwrite the
        // acceptance cache with the loser's id.
        const taken = current === TRIP_STATUS.ACCEPTED || current === TRIP_STATUS.STARTED;
        this.logger.warn(
          `[${params.context}] TRIP_ACCEPTED refused for driver ${params.driverId} trip ${params.tripId} — ${describeStatus(current)}${known ? ` (driver ${known})` : ''}`,
        );
        return {
          ok: false,
          message: taken
            ? 'Trip already accepted by another driver'
            : `Trip is no longer available (${describeStatus(current)})`,
          code: taken ? 'TRIP_TAKEN' : 'TRIP_UNAVAILABLE',
          status: current,
          tripId: params.tripId,
        };
      }

      const updated = await this.writeStatus({
        tripId: params.tripId,
        status: TRIP_STATUS.ACCEPTED,
        driverId: params.driverId,
        vehicleNo: params.vehicleNo,
      });

      if (!updated) {
        return { ok: false, message: 'Backend rejected status update' };
      }

      this.pendingTerminal.clearAttempt(params.driverId, params.tripId);
      this.disconnectTracker.clearDisconnectFlag(params.driverId);
      this.driverState.setOnTrip(params.driverId, params.tripId, params.vehicleNo);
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
      const { verdict, current } = await this.checkTransition(
        params.tripId,
        params.status,
      );
      // A cancel on a trip that has already ended (timed out, completed,
      // cancelled by either side) has nothing left to do: report it as done,
      // with the real status, so the app can leave the search screen.
      if (
        verdict === 'duplicate' ||
        (verdict === 'conflict' && current !== null && current !== TRIP_STATUS.STARTED)
      ) {
        this.logger.log(
          `[${params.context}] ${params.event} for trip ${params.tripId} — trip already ${describeStatus(current)}, nothing to do`,
        );
        return { ok: true, duplicate: true, tripId: params.tripId, status: current ?? undefined };
      }
      if (verdict === 'conflict') {
        this.logger.warn(
          `[${params.context}] ${params.event} refused for trip ${params.tripId} — trip is ${describeStatus(current)}`,
        );
        return {
          ok: false,
          message: `Trip is ${describeStatus(current)}`,
          code: 'TRIP_STATE_CONFLICT',
          status: current ?? undefined,
          tripId: params.tripId,
        };
      }

      this.logger.log(
        `[${params.context}] PATCH status ${params.status} for trip ${params.tripId} user ${params.userId}`,
      );

      const updated = await this.writeStatus({
        tripId: params.tripId,
        status: params.status,
        userId: params.userId,
        reason: params.reason,
      });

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
              this.offerManager.getDriverIdsWithActiveOfferForTrip(params.tripId),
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
