import { Logger } from '@nestjs/common';
import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { ConnectionManagerService } from '../services/connection-manager.service';
import { DriverQueueService } from '../services/driver-queue.service';
import { OfferManagerService } from '../services/offer-manager.service';
import { BackendApiService } from '../services/backend-api.service';
import { LocationCacheService } from '../services/location-cache.service';
import { DisconnectGraceService } from '../services/disconnect-grace.service';
import { TripParticipantsService } from '../services/trip-participants.service';
import { TripEventEmitterService } from '../services/trip-event-emitter.service';
import { TripLifecycleService } from '../services/trip-lifecycle.service';
import type { SocketAck } from '../services/trip-lifecycle.service';
import { DriverStateService } from '../services/driver-state.service';
import { TripRejectionCooldownService } from '../services/trip-rejection-cooldown.service';
import { SocketRegistrationService } from '../services/socket-registration.service';
import { DriverDisconnectTrackerService } from '../services/driver-disconnect-tracker.service';
import { PendingTerminalService } from '../services/pending-terminal.service';
import { TripAcceptanceCacheService } from '../services/trip-acceptance-cache.service';
import { TripRequestTimeoutService } from '../services/trip-request-timeout.service';
import { EVENTS } from '../../config/events.constant';
import { SocketIdentityService } from '../auth/socket-identity.service';
import { socketAuthConfig } from '../auth/auth.config';
import {
  LOCATION_UPDATE_THROTTLE_MS,
  LOCATION_PERSIST_INTERVAL_MS,
  SOCKET_PING_INTERVAL_MS,
  SOCKET_PING_TIMEOUT_MS,
  TRIP_STATUS,
  REOFFER_STATUS_LOOKUPS,
  REOFFER_LOOKUP_RETRY_MS,
  REOFFER_RETRY_MS,
  REOFFER_MAX_ATTEMPTS,
} from '../../config/app.config';
import {
  normalizeStartOtp,
  normalizeTripId,
  TripId,
  tripIdKey,
  tripIdsEqual,
} from '../utils/trip-id.util';
import {
  DriverCoordinatePayload,
  DriverCoordinates,
  resolveDriverCoordinates,
} from '../utils/coordinates.util';
import { TripCompletedSocketDto, TripStartedSocketDto } from '../dto/trip.dto';

const MAX_SHARED_ETA_SECONDS = 6 * 60 * 60;
const MAX_SHARED_REMAINING_METERS = 500 * 1000;
const MAX_SHARED_ETA_AGE_MS = 2 * 60 * 1000;
function sharedEtaFields(payload: {
  etaSeconds?: unknown;
  remainingMeters?: unknown;
  etaAgeMs?: unknown;
}): { etaSeconds?: number; remainingMeters?: number; etaAgeMs?: number } {
  const eta = Number(payload?.etaSeconds);
  const meters = Number(payload?.remainingMeters);
  const age = Number(payload?.etaAgeMs);
  if (
    !Number.isFinite(eta) ||
    eta < 0 ||
    eta > MAX_SHARED_ETA_SECONDS ||
    !Number.isFinite(meters) ||
    meters < 0 ||
    meters > MAX_SHARED_REMAINING_METERS ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > MAX_SHARED_ETA_AGE_MS
  ) {
    return {};
  }
  return {
    etaSeconds: Math.round(eta),
    remainingMeters: Math.round(meters),
    etaAgeMs: Math.round(age),
  };
}

@WebSocketGateway({
  cors: { origin: '*' },
  pingInterval: SOCKET_PING_INTERVAL_MS,
  pingTimeout: SOCKET_PING_TIMEOUT_MS,
})
export class TripsGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(TripsGateway.name);

  // Throttle high-frequency GPS updates per driver
  private lastLocationUpdateAt = new Map<string, number>();
  private lastLocationPersistAt = new Map<string, number>();

  private readonly driverRegisterChains = new Map<string, Promise<void>>();

  constructor(
    private readonly connectionManager: ConnectionManagerService,
    private readonly driverQueue: DriverQueueService,
    private readonly offerManager: OfferManagerService,
    private readonly backendApi: BackendApiService,
    private readonly locationCache: LocationCacheService,
    private readonly disconnectGrace: DisconnectGraceService,
    private readonly tripParticipants: TripParticipantsService,
    private readonly tripEventEmitter: TripEventEmitterService,
    private readonly tripLifecycle: TripLifecycleService,
    private readonly driverState: DriverStateService,
    private readonly rejectionCooldown: TripRejectionCooldownService,
    private readonly socketRegistration: SocketRegistrationService,
    private readonly disconnectTracker: DriverDisconnectTrackerService,
    private readonly pendingTerminal: PendingTerminalService,
    private readonly acceptanceCache: TripAcceptanceCacheService,
    private readonly tripRequestTimeout: TripRequestTimeoutService,
    private readonly socketIdentity: SocketIdentityService,
  ) {}

  afterInit() {
    this.logger.log('WebSocket Gateway initialized');
    this.rejectionCooldown.setExpireHandler((driverId, tripId) =>
      this.handleRejectionCooldownExpired(driverId, tripId),
    );
  }

  handleConnection(client: Socket) {
    this.logger.log(`New socket connection: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    this.socketRegistration.clearSocket(client.id);
    this.offerManager.clearSocketOfferTracking(client.id);

    const driverId = this.connectionManager.removeDriverBySocketId(client.id);
    const userId = this.connectionManager.removeUserBySocketId(client.id);

    if (driverId) {
      const activeTripId = this.driverState.getActiveTripId(driverId);
      const onActiveTrip = this.driverState.isOnTrip(driverId) && activeTripId;

      if (onActiveTrip) {
        this.logger.log(
          `[disconnect] Driver ${driverId} disconnected during active trip ${activeTripId} (socket ${client.id})`,
        );
        this.offerManager.onDriverDisconnectDuringActiveTrip(driverId);
        this.disconnectTracker.recordDisconnect(driverId, client.id);
        this.emitDriverConnectionEvent(
          EVENTS.DRIVER_DISCONNECTED,
          activeTripId,
          driverId,
        );
      } else {
        this.logger.log(
          `[disconnect] Driver ${driverId} disconnected (socket ${client.id}) — scheduling grace cleanup`,
        );
        this.offerManager.onDriverDisconnect(driverId);
        this.disconnectGrace.scheduleDriverCleanup(driverId, () => {
          this.offerManager.cleanupDriver(driverId);
        });
      }
    }

    if (userId) {
      this.logger.log(
        `[disconnect] User ${userId} disconnected (socket ${client.id})`,
      );
    }
  }

  private async withDriverRegisterLock<T>(
    driverId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.driverRegisterChains.get(driverId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.driverRegisterChains.set(driverId, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.driverRegisterChains.get(driverId) === chained) {
        this.driverRegisterChains.delete(driverId);
      }
    }
  }

  private async resolveRestoredTripId(
    entityId: string | number,
    providedTripId: TripId | null | undefined,
    skipTripRestore: boolean,
    fetchActiveTrip: () => Promise<TripId | null>,
  ): Promise<TripId | null> {
    if (skipTripRestore) {
      return normalizeTripId(providedTripId ?? undefined);
    }

    const normalizedProvided = normalizeTripId(providedTripId ?? undefined);
    if (normalizedProvided) {
      if (this.pendingTerminal.isBlocked(entityId, normalizedProvided)) {
        return null;
      }
      if (!this.isClaimedTripConsistent(entityId, normalizedProvided)) {
        return null;
      }
      return normalizedProvided;
    }

    const restored = await fetchActiveTrip();
    if (restored && this.pendingTerminal.isBlocked(entityId, restored)) {
      this.logger.warn(
        `[rejoin] Skipping restore for ${entityId} trip ${tripIdKey(restored)} — pending terminal attempt`,
      );
      return null;
    }

    return restored;
  }

  /**
   * R2: REGISTER_* trusted the tripId the client sent and joined its room.
   * If Nest already knows the trip's driver and user and the caller is
   * neither, log it; with SOCKET_AUTH_MODE=enforce, do not join.
   */
  private isClaimedTripConsistent(
    entityId: string | number,
    tripId: TripId,
  ): boolean {
    const participants = this.tripParticipants.get(tripId);
    if (!participants || (!participants.driverId && !participants.userId)) {
      return true;
    }
    const id = String(entityId);
    if (
      String(participants.driverId ?? '') === id ||
      String(participants.userId ?? '') === id
    ) {
      return true;
    }
    const enforce = socketAuthConfig().mode === 'enforce';
    this.logger.warn(
      `[rejoin-check:${enforce ? 'enforce' : 'log'}] ${id} claimed trip ${tripIdKey(tripId)} owned by driver ${participants.driverId ?? '?'} / user ${participants.userId ?? '?'}`,
    );
    return !enforce;
  }

  private clearDriverTripAssociation(
    driverId: string | number,
    previousTripId?: TripId | null,
  ): void {
    const tripToLeave =
      previousTripId ?? this.driverState.getActiveTripId(driverId);

    if (tripToLeave) {
      this.connectionManager.leaveDriverFromTripRoom(
        this.server,
        driverId,
        tripToLeave,
      );
    }

    this.tripParticipants.clearDriver(driverId);
    this.driverState.setOnline(driverId);
  }

  private clearUserTripAssociation(
    userId: string | number,
    tripId?: TripId | null,
  ): void {
    if (tripId) {
      this.connectionManager.leaveUserFromTripRoom(this.server, userId, tripId);
    }

    this.tripParticipants.clearUser(userId);
  }

  private emitDriverConnectionEvent(
    event: typeof EVENTS.DRIVER_DISCONNECTED,
    tripId: TripId,
    driverId: string | number,
  ): void {
    const payload = { tripId, driverId };

    this.tripEventEmitter.emitToTripRoom(
      this.server,
      tripId,
      event,
      payload,
      `driver-connection:${event}`,
      { driverId },
    );

    const participants = this.tripParticipants.get(tripId);
    if (
      participants?.userId &&
      !this.tripEventEmitter.isUserInTripRoom(
        this.server,
        tripId,
        participants.userId,
      )
    ) {
      this.tripEventEmitter.emitDirectToUser(
        this.server,
        participants.userId,
        event,
        payload,
        `driver-connection:${event}:fallback`,
      );
    }
  }

  private async handleRejectionCooldownExpired(
    driverId: string,
    tripId: TripId,
    attempt = 1,
  ): Promise<void> {
    // One failed or slow PHP lookup used to drop the re-offer for good (QA
    // trip 1462). Retry the lookup; if it is still unknown, re-queue anyway:
    // validateTripForOffer checks the trip again before anything is sent.
    let status: number | null = null;
    for (let lookup = 1; lookup <= REOFFER_STATUS_LOOKUPS; lookup += 1) {
      status = await this.backendApi.fetchTripStatus(tripId);
      if (status !== null) {
        break;
      }
      if (lookup < REOFFER_STATUS_LOOKUPS) {
        await new Promise((resolve) =>
          setTimeout(resolve, REOFFER_LOOKUP_RETRY_MS),
        );
      }
    }

    if (status !== null && status !== TRIP_STATUS.REQUESTED) {
      this.logger.log(
        `[rejection-cooldown] Trip ${tripIdKey(tripId)} status is ${status} — not re-adding for driver ${driverId}`,
      );
      return;
    }

    if (!this.driverState.canReceiveOffers(driverId)) {
      // The driver may be mid-reconnect or finishing another offer; look again
      // shortly instead of dropping the trip for this driver.
      if (attempt < REOFFER_MAX_ATTEMPTS) {
        this.logger.log(
          `[rejection-cooldown] Driver ${driverId} cannot receive offers yet — retrying trip ${tripIdKey(tripId)} in ${REOFFER_RETRY_MS / 1000}s (attempt ${attempt})`,
        );
        setTimeout(() => {
          void this.handleRejectionCooldownExpired(
            driverId,
            tripId,
            attempt + 1,
          );
        }, REOFFER_RETRY_MS);
      } else {
        this.logger.log(
          `[rejection-cooldown] Driver ${driverId} cannot receive offers — giving up on trip ${tripIdKey(tripId)} after ${attempt} attempts`,
        );
      }
      return;
    }

    if (status === null) {
      this.logger.warn(
        `[rejection-cooldown] Trip ${tripIdKey(tripId)} status unknown after ${REOFFER_STATUS_LOOKUPS} lookups — re-queueing for driver ${driverId}; offer-time validation decides`,
      );
    }

    const result = this.driverQueue.upsertTripToDriver(driverId, tripId);
    if (!this.offerManager.hasOffer(driverId)) {
      this.offerManager.offerNextTrip(this.server, driverId);
      this.logger.log(
        `[rejection-cooldown] Trip ${tripIdKey(tripId)} re-queued for driver ${driverId} (status 1, ${result})`,
      );
    }
  }

  private syncUserTripState(
    client: Socket,
    userId: string | number,
    tripId: TripId,
  ) {
    this.logger.log(
      `[rejoin-sync] User ${userId} rejoined trip ${tripId} — checking cached state`,
    );

    const cachedAcceptance =
      this.acceptanceCache.get(tripId) ??
      this.reconstructAcceptanceFromActiveState(tripId);

    if (cachedAcceptance) {
      if (!this.acceptanceCache.get(tripId)) {
        this.acceptanceCache.set(cachedAcceptance);
      }
      this.logger.log(
        `[rejoin-sync] Pushing ${EVENTS.TRIP_ACCEPTED} to user ${userId} for trip ${tripId}: ${JSON.stringify(cachedAcceptance)}`,
      );
      client.emit(EVENTS.TRIP_ACCEPTED, cachedAcceptance);
    } else {
      this.logger.log(
        `[rejoin-sync] No cached acceptance for trip ${tripId} — user ${userId} will rely on room events or HTTP fetch`,
      );
    }

    const lastLocation = this.locationCache.get(tripId);
    if (lastLocation) {
      this.logger.log(
        `[rejoin-sync] Pushing ${EVENTS.DRIVER_LOCATION_UPDATE} to user ${userId} for trip ${tripId}: ${JSON.stringify(lastLocation)}`,
      );
      client.emit(EVENTS.DRIVER_LOCATION_UPDATE, lastLocation);
    } else {
      this.logger.log(`[rejoin-sync] No cached location for trip ${tripId}`);
    }
  }

  private reconstructAcceptanceFromActiveState(tripId: TripId) {
    const participants = this.tripParticipants.get(tripId);
    const driverId =
      participants?.driverId ?? this.driverState.findDriverOnTrip(tripId);

    if (!driverId) {
      return null;
    }

    if (
      !this.driverState.isAssigneeForTrip(driverId, tripId) &&
      !participants?.driverId
    ) {
      return null;
    }

    const vehicleNo = this.driverState.getVehicleNo(driverId);
    return {
      tripId,
      driverId,
      ...(vehicleNo ? { vehicleNo } : {}),
    };
  }

  private clearAcceptanceCache(tripId: TripId): void {
    this.acceptanceCache.clear(tripId);
  }

  private resolveDriverId(
    client: Socket,
    payloadDriverId?: string | number,
  ): string | null {
    const socketDriverId = this.connectionManager.findDriverIdBySocket(
      client.id,
    );
    if (!socketDriverId) {
      return null;
    }
    if (
      payloadDriverId !== undefined &&
      String(payloadDriverId) !== String(socketDriverId)
    ) {
      return null;
    }
    return socketDriverId;
  }

  private resolveUserId(
    client: Socket,
    payloadUserId?: string | number,
  ): string | null {
    const socketUserId = this.connectionManager.findUserIdBySocket(client.id);
    if (!socketUserId) {
      return null;
    }
    if (
      payloadUserId !== undefined &&
      String(payloadUserId) !== String(socketUserId)
    ) {
      return null;
    }
    return socketUserId;
  }

  private cacheVehicleNo(
    driverId: string,
    vehicleNo?: string,
  ): string | undefined {
    if (vehicleNo) {
      this.driverState.setVehicleNo(driverId, vehicleNo);
    }
    return vehicleNo ?? this.driverState.getVehicleNo(driverId);
  }

  private resolveEventCoordinates(
    tripId: TripId,
    payload: DriverCoordinatePayload,
  ): DriverCoordinates | null {
    const fromPayload = resolveDriverCoordinates(payload);
    if (fromPayload) {
      return fromPayload;
    }

    const cached = this.locationCache.get(tripId);
    if (!cached) {
      return null;
    }

    return resolveDriverCoordinates({
      latitude: cached.latitude,
      longitude: cached.longitude,
    });
  }

  private isValidCoordinate(latitude: number, longitude: number): boolean {
    return (
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      latitude >= -90 &&
      latitude <= 90 &&
      longitude >= -180 &&
      longitude <= 180
    );
  }

  @SubscribeMessage(EVENTS.DRIVER_LOCATION)
  handleDriverLocation(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      tripId: number | string;
      latitude: number;
      longitude: number;
      heading?: number;
      speed?: number;
      timestamp?: number;
      etaSeconds?: number;
      remainingMeters?: number;
      etaAgeMs?: number;
    },
  ): { ok: boolean; message?: string } {
    const driverId = this.resolveDriverId(client);
    if (!driverId) {
      this.logger.warn(
        `${EVENTS.DRIVER_LOCATION} from unregistered socket ${client.id}`,
      );
      return { ok: false, message: 'Driver not registered' };
    }

    const tripId = normalizeTripId(payload?.tripId);
    const latitude = Number(payload?.latitude);
    const longitude = Number(payload?.longitude);

    if (!tripId) {
      this.logger.warn(
        `Driver ${driverId} sent ${EVENTS.DRIVER_LOCATION} with invalid tripId`,
      );
      return { ok: false, message: 'Invalid tripId' };
    }

    if (!this.isValidCoordinate(latitude, longitude)) {
      this.logger.warn(
        `Driver ${driverId} sent ${EVENTS.DRIVER_LOCATION} with invalid coordinates`,
      );
      return { ok: false, message: 'Invalid coordinates' };
    }

    const room = this.connectionManager.tripRoom(tripId);
    if (!client.rooms.has(room)) {
      this.logger.warn(
        `Driver ${driverId} sent ${EVENTS.DRIVER_LOCATION} for trip ${tripId} but is not in ${room}`,
      );
      return { ok: false, message: 'Driver not in trip room' };
    }

    const now = Date.now();
    const lastUpdateAt = this.lastLocationUpdateAt.get(driverId) ?? 0;
    if (now - lastUpdateAt < LOCATION_UPDATE_THROTTLE_MS) {
      return { ok: true, message: 'Throttled' };
    }
    this.lastLocationUpdateAt.set(driverId, now);

    const update = {
      tripId,
      driverId,
      latitude,
      longitude,
      ...(payload.heading !== undefined && {
        heading: Number(payload.heading),
      }),
      ...(payload.speed !== undefined && { speed: Number(payload.speed) }),
      timestamp: payload.timestamp ?? now,
      // F7 shared ETA: the driver's own ETA, passed through so the customer
      // shows the same numbers. Dropped if it is not a sane number.
      ...sharedEtaFields(payload),
    };

    this.logger.log(
      `[location] Emitting ${EVENTS.DRIVER_LOCATION_UPDATE} to room ${room} for trip ${tripId}`,
    );
    this.tripEventEmitter.emitToTripRoom(
      this.server,
      tripId,
      EVENTS.DRIVER_LOCATION_UPDATE,
      update,
      'driver-location',
      { driverId },
    );
    this.locationCache.set(tripId, update);
    // R20: broadcast every update, but write to PHP at most every few seconds
    // (was one PATCH per driver per second).
    const lastPersistAt = this.lastLocationPersistAt.get(driverId) ?? 0;
    if (now - lastPersistAt >= LOCATION_PERSIST_INTERVAL_MS) {
      this.lastLocationPersistAt.set(driverId, now);
      this.backendApi.persistDriverLocation(update);
    }

    return { ok: true };
  }

  /**
   * The driver app emits DRIVER_OFFLINE when the driver switches offline, then
   * closes the socket. It used to be ignored: the disconnect looked like a
   * network drop, the driver sat in 'reconnecting' for the 30 s grace and kept
   * its queue, so stale offers came back the next time it went online.
   */
  @SubscribeMessage(EVENTS.DRIVER_OFFLINE)
  handleDriverOffline(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { driverId?: string | number },
  ): SocketAck {
    const driverId = this.resolveDriverId(client, payload?.driverId);
    if (!driverId) {
      return { ok: false, message: 'Driver not registered' };
    }

    if (this.driverState.isOnTrip(driverId)) {
      this.logger.warn(
        `[offline] Driver ${driverId} went offline during trip ${this.driverState.getActiveTripId(driverId)} — keeping trip state`,
      );
      return { ok: true };
    }

    this.offerManager.clearOffer(driverId);
    this.driverQueue.clearDriverQueue(driverId, 'Driver went offline');
    this.disconnectGrace.cancelDriverCleanup(driverId);
    this.driverState.setOffline(driverId);
    // Forget this socket so the disconnect that follows is not treated as a drop.
    this.connectionManager.removeDriverBySocketId(client.id);
    this.offerManager.clearSocketOfferTracking(client.id);
    this.logger.log(
      `[offline] Driver ${driverId} went offline (socket ${client.id})`,
    );
    return { ok: true };
  }

  @SubscribeMessage(EVENTS.REGISTER_DRIVER)
  async handleRegisterDriver(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      driverId: string | number;
      tripId?: string | number | null;
      skipTripRestore?: boolean;
    },
  ): Promise<SocketAck | void> {
    this.logger.log(
      `Received ${EVENTS.REGISTER_DRIVER} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );
    const { driverId, tripId, skipTripRestore } = payload;
    if (!driverId) {
      this.logger.warn('REGISTER_DRIVER called without driverId');
      return { ok: false, message: 'Driver not registered' };
    }
    if (!this.socketIdentity.checkRegistration(client, 'driver', driverId)) {
      return { ok: false, message: 'Not authorised' };
    }

    const skipRestore = skipTripRestore === true;
    if (
      this.socketRegistration.isDuplicateDriverRegister(
        client.id,
        driverId,
        tripId,
        skipRestore,
      )
    ) {
      if (
        (tripId === null || tripId === undefined) &&
        this.driverState.isOnTrip(driverId)
      ) {
        this.clearDriverTripAssociation(driverId);
        this.logger.log(
          `[rejoin] Driver ${driverId} duplicate register cleared stale on_trip state`,
        );
      }
      return { ok: true, duplicate: true };
    }

    return this.withDriverRegisterLock(String(driverId), async () => {
      const previousTripId = this.driverState.getActiveTripId(driverId);
      const blockedTripId = normalizeTripId(tripId ?? undefined);

      if (
        blockedTripId &&
        this.pendingTerminal.isBlocked(driverId, blockedTripId)
      ) {
        this.socketRegistration.recordDriverRegister(
          client.id,
          driverId,
          tripId,
          skipRestore,
        );
        return {
          ok: false,
          retryComplete: true,
          tripId: blockedTripId,
          message: 'Recent trip completion failed — retry required',
        };
      }

      this.connectionManager.addDriver(driverId, client.id);
      this.connectionManager.joinDriverPersonalRoom(
        this.server,
        driverId,
        client,
      );
      this.disconnectGrace.cancelDriverCleanup(driverId);

      if (this.driverState.isReconnecting(driverId)) {
        this.driverState.setOnline(driverId);
      }

      const activeTripId = await this.resolveRestoredTripId(
        driverId,
        tripId,
        skipRestore,
        () => this.backendApi.fetchDriverActiveTrip(driverId),
      );

      if (activeTripId) {
        this.connectionManager.joinSocketToTripRoom(client, activeTripId);
        this.driverState.setOnTrip(driverId, activeTripId);
        this.tripParticipants.setDriver(activeTripId, driverId);
        this.logger.log(
          `[rejoin] Driver ${driverId} joined active trip ${activeTripId} | ${this.tripEventEmitter.getRoomDebugInfo(this.server, activeTripId)}`,
        );

        if (
          this.disconnectTracker.shouldEmitDriverReconnected(
            driverId,
            client.id,
          )
        ) {
          this.disconnectTracker.clearDisconnectFlag(driverId);
          this.emitDriverConnectionEvent(
            EVENTS.DRIVER_RECONNECTED,
            activeTripId,
            driverId,
          );
        }
      } else {
        this.clearDriverTripAssociation(driverId, previousTripId);
        this.logger.log(
          `[rejoin] Driver ${driverId} registered (no active trip)`,
        );
      }

      this.socketRegistration.recordDriverRegister(
        client.id,
        driverId,
        tripId,
        skipRestore,
      );

      if (this.driverState.canReceiveOffers(driverId)) {
        await this.offerManager.recoverPendingOffersOnRegister(
          this.server,
          driverId,
          client.id,
        );
      } else {
        this.logger.log(
          `[rejoin] Driver ${driverId} on active trip — skipping offer flow`,
        );
      }

      return { ok: true };
    });
  }

  @SubscribeMessage(EVENTS.REGISTER_USER)
  async handleRegisterUser(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      userId: string | number;
      tripId?: string | number | null;
      skipTripRestore?: boolean;
    },
  ): Promise<SocketAck | void> {
    this.logger.log(
      `Received ${EVENTS.REGISTER_USER} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );
    const { userId, tripId, skipTripRestore } = payload;
    if (!userId) {
      this.logger.warn('REGISTER_USER called without userId');
      return { ok: false, message: 'User not registered' };
    }
    if (!this.socketIdentity.checkRegistration(client, 'user', userId)) {
      return { ok: false, message: 'Not authorised' };
    }

    const skipRestore = skipTripRestore === true;
    if (
      this.socketRegistration.isDuplicateUserRegister(
        client.id,
        userId,
        tripId,
        skipRestore,
      )
    ) {
      return { ok: true, duplicate: true };
    }

    this.connectionManager.addUser(userId, client.id);

    const activeTripId = await this.resolveRestoredTripId(
      userId,
      tripId,
      skipRestore,
      () => this.backendApi.fetchUserActiveTrip(userId),
    );

    if (activeTripId) {
      this.connectionManager.joinSocketToTripRoom(client, activeTripId);
      this.logger.log(
        `[rejoin] User ${userId} joined trip room ${activeTripId} | ${this.tripEventEmitter.getRoomDebugInfo(this.server, activeTripId)}`,
      );
      this.tripParticipants.setUser(activeTripId, userId);
      this.syncUserTripState(client, userId, activeTripId);
    } else {
      this.clearUserTripAssociation(userId, normalizeTripId(tripId));
      this.logger.log(`[rejoin] User ${userId} registered (no active trip)`);
    }

    this.socketRegistration.recordUserRegister(
      client.id,
      userId,
      tripId,
      skipRestore,
    );

    return { ok: true };
  }

  @SubscribeMessage(EVENTS.TRIP_ACCEPTED)
  async handleAcceptOffer(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      tripId: number | string;
      driverId?: string | number;
      vehicleNo?: string;
    },
  ): Promise<SocketAck> {
    this.logger.log(
      `Received ${EVENTS.TRIP_ACCEPTED} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );
    const normalizedTripId = normalizeTripId(payload?.tripId);
    const driverId = this.resolveDriverId(client, payload?.driverId);

    if (!driverId) {
      this.logger.warn(
        'TRIP_ACCEPTED from unregistered or mismatched driver socket',
      );
      return { ok: false, message: 'Driver not registered' };
    }

    if (!normalizedTripId) {
      this.logger.warn('TRIP_ACCEPTED called with invalid tripId');
      return { ok: false, message: 'Invalid tripId' };
    }

    if (this.tripRequestTimeout.isTerminal(normalizedTripId)) {
      this.logger.log(
        `[accept] Ignoring TRIP_ACCEPTED for trip ${normalizedTripId} — trip request timed out`,
      );
      return { ok: true, duplicate: true, tripId: normalizedTripId };
    }

    const result = this.offerManager.handleAccept(driverId, normalizedTripId);
    if (!result.valid) {
      this.offerManager.clearOffer(driverId);
      this.offerManager.offerNextTrip(this.server, driverId);
      // A tap that lands just after someone else won has no offer left.
      const winner = this.acceptanceCache.get(normalizedTripId);
      if (winner && String(winner.driverId) !== String(driverId)) {
        return {
          ok: false,
          message: 'Trip already accepted by another driver',
        };
      }
      return { ok: false, message: 'No valid offer for this trip' };
    }

    try {
      const vehicleNo = this.cacheVehicleNo(driverId, payload.vehicleNo);
      const acceptPayload = {
        tripId: normalizedTripId,
        driverId,
        ...(vehicleNo && { vehicleNo }),
      };

      // Snapshot the offer pool before acceptance clears queues, so the other
      // drivers holding this trip can still be notified.
      const poolDriverIds = this.tripEventEmitter.getTripPoolDriverIds(
        normalizedTripId,
        this.offerManager.getDriverIdsWithActiveOfferForTrip(normalizedTripId),
      );

      const acceptResult = await this.tripLifecycle.processAcceptLifecycle(
        this.server,
        client,
        {
          tripId: normalizedTripId,
          driverId,
          vehicleNo,
          broadcastPayload: acceptPayload,
          context: 'socket-accept',
        },
      );

      if (!acceptResult.ok) {
        this.driverQueue.removeTripFromDriver(driverId, normalizedTripId);
        if (this.driverState.canReceiveOffers(driverId)) {
          this.offerManager.offerNextTrip(this.server, driverId);
        }
        return acceptResult;
      }

      this.offerManager.confirmAccept(driverId, normalizedTripId);

      if (acceptResult.duplicate) {
        return acceptResult;
      }

      const participants = this.tripParticipants.get(normalizedTripId);
      if (!participants?.userId) {
        this.logger.warn(
          `[accept] No userId registered for trip ${normalizedTripId} — user must rejoin or fetch via HTTP`,
        );
      } else if (
        this.tripEventEmitter.isUserInTripRoom(
          this.server,
          normalizedTripId,
          participants.userId,
        )
      ) {
        // Already delivered through the trip room — a direct emit would duplicate it.
        this.logger.log(
          `[accept] User ${participants.userId} already received ${EVENTS.TRIP_ACCEPTED} via trip room`,
        );
      } else {
        this.tripEventEmitter.emitDirectToUser(
          this.server,
          participants.userId,
          EVENTS.TRIP_ACCEPTED,
          acceptPayload,
          'socket-accept:fallback',
        );
      }

      this.tripEventEmitter.emitAcceptedByOtherDrivers(
        this.server,
        normalizedTripId,
        driverId,
        'socket-accept',
        { poolDriverIds },
      );

      this.offerManager.clearAllOffersForTrip(
        this.server,
        normalizedTripId,
        driverId,
      );

      this.pendingTerminal.clearAttempt(driverId, normalizedTripId);

      this.logger.log(
        `[accept] Trip ${normalizedTripId} acceptance complete | ${this.tripEventEmitter.getRoomDebugInfo(this.server, normalizedTripId)}`,
      );

      return acceptResult;
    } catch (err) {
      this.logger.error(
        `Failed to accept trip ${normalizedTripId}: ${(err as Error).message}`,
      );
      this.driverQueue.removeTripFromDriver(driverId, normalizedTripId);
      this.offerManager.offerNextTrip(this.server, driverId);
      return { ok: false, message: 'Internal error processing acceptance' };
    }
  }

  @SubscribeMessage(EVENTS.TRIP_STARTED)
  async handleTripStarted(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TripStartedSocketDto,
  ): Promise<SocketAck> {
    this.logger.log(
      `Received ${EVENTS.TRIP_STARTED} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );

    const tripId = normalizeTripId(payload?.tripId);
    const driverId = this.resolveDriverId(client, payload?.driverId);

    if (!driverId) {
      return { ok: false, message: 'Driver not registered' };
    }
    if (!tripId) {
      return { ok: false, message: 'Invalid tripId' };
    }

    const coordinates = this.resolveEventCoordinates(tripId, payload);
    if (!coordinates) {
      return { ok: false, message: 'Invalid coordinates' };
    }

    const vehicleNo = this.cacheVehicleNo(driverId, payload.vehicleNo);

    return this.tripLifecycle.processDriverLifecycle(this.server, client, {
      event: EVENTS.TRIP_STARTED,
      status: TRIP_STATUS.STARTED,
      tripId,
      driverId,
      vehicleNo,
      lat: coordinates.lat,
      lng: coordinates.lng,
      otp: normalizeStartOtp(payload?.otp),
      broadcastPayload: {
        tripId,
        driverId,
        lat: coordinates.lat,
        lng: coordinates.lng,
        ...(vehicleNo && { vehicleNo }),
      },
      context: 'socket-started',
    });
  }

  @SubscribeMessage(EVENTS.TRIP_COMPLETED)
  async handleTripCompleted(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TripCompletedSocketDto,
  ): Promise<SocketAck> {
    this.logger.log(
      `Received ${EVENTS.TRIP_COMPLETED} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );

    const tripId = normalizeTripId(payload?.tripId);
    const driverId = this.resolveDriverId(client, payload?.driverId);

    if (!driverId) {
      return { ok: false, message: 'Driver not registered' };
    }
    if (!tripId) {
      return { ok: false, message: 'Invalid tripId' };
    }

    const coordinates = this.resolveEventCoordinates(tripId, payload);
    if (!coordinates) {
      return { ok: false, message: 'Invalid coordinates' };
    }

    const vehicleNo = this.cacheVehicleNo(driverId, payload.vehicleNo);

    const result = await this.tripLifecycle.processDriverLifecycle(
      this.server,
      client,
      {
        event: EVENTS.TRIP_COMPLETED,
        status: TRIP_STATUS.COMPLETED,
        tripId,
        driverId,
        vehicleNo,
        lat: coordinates.lat,
        lng: coordinates.lng,
        driversFeedback: payload.driversFeedback,
        usersRating: payload.feedbackUsersRating,
        broadcastPayload: {
          tripId,
          driverId,
          lat: coordinates.lat,
          lng: coordinates.lng,
          ...(vehicleNo && { vehicleNo }),
          ...(payload.driversFeedback !== undefined && {
            driversFeedback: payload.driversFeedback,
          }),
          ...(payload.feedbackUsersRating !== undefined && {
            feedbackUsersRating: payload.feedbackUsersRating,
          }),
        },
        context: 'socket-completed',
        terminal: true,
      },
    );

    if (result.ok) {
      this.clearAcceptanceCache(tripId);
    }

    return result;
  }

  @SubscribeMessage(EVENTS.TRIP_CANCELLED_BY_DRIVER)
  async handleTripCancelledByDriver(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      tripId: number | string;
      driverId?: string | number;
      vehicleNo?: string;
      driversFeedback?: string;
      reason?: string;
    },
  ): Promise<SocketAck> {
    this.logger.log(
      `Received ${EVENTS.TRIP_CANCELLED_BY_DRIVER} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );

    const tripId = normalizeTripId(payload?.tripId);
    const driverId = this.resolveDriverId(client, payload?.driverId);

    if (!driverId) {
      return { ok: false, message: 'Driver not registered' };
    }
    if (!tripId) {
      return { ok: false, message: 'Invalid tripId' };
    }

    const vehicleNo = this.cacheVehicleNo(driverId, payload.vehicleNo);
    const driversFeedback = payload.driversFeedback ?? payload.reason;

    const result = await this.tripLifecycle.processDriverLifecycle(
      this.server,
      client,
      {
        event: EVENTS.TRIP_CANCELLED_BY_DRIVER,
        status: TRIP_STATUS.CANCELLED_BY_DRIVER,
        tripId,
        driverId,
        vehicleNo,
        driversFeedback,
        reason: payload.reason,
        broadcastPayload: {
          tripId,
          driverId,
          ...(driversFeedback !== undefined && { reason: driversFeedback }),
          ...(vehicleNo && { vehicleNo }),
        },
        context: 'socket-cancelled-by-driver',
        terminal: true,
        clearOffers: true,
      },
    );

    if (result.ok) {
      this.clearAcceptanceCache(tripId);
    }

    return result;
  }

  @SubscribeMessage(EVENTS.TRIP_REJECTED)
  handleRejectOffer(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      tripId: number | string;
      driverId?: string | number;
      reason?: string;
    },
  ): SocketAck {
    this.logger.log(
      `Received ${EVENTS.TRIP_REJECTED} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );
    const normalizedTripId = normalizeTripId(payload?.tripId);
    const driverId = this.resolveDriverId(client, payload?.driverId);

    if (!driverId) {
      this.logger.warn('TRIP_REJECTED from unknown socket');
      return { ok: false, message: 'Driver not registered' };
    }

    if (!normalizedTripId) {
      this.logger.warn('TRIP_REJECTED called with invalid tripId');
      return { ok: false, message: 'Invalid tripId' };
    }

    if (this.shouldIgnoreRejection(driverId, normalizedTripId)) {
      this.logger.log(
        `[reject] Ignoring TRIP_REJECTED from driver ${driverId} for trip ${normalizedTripId} — trip already accepted / past offer stage`,
      );
      return { ok: true, duplicate: true };
    }

    // Older apps still send offer_timeout after INCOMING_TRIP_EXPIRED; the
    // server already started the cooldown at its own expiry, so a second
    // record would double the wait (30 s -> 60 s).
    if (
      payload.reason === 'offer_timeout' &&
      this.rejectionCooldown.isHidden(driverId, normalizedTripId)
    ) {
      return { ok: true, duplicate: true };
    }

    this.rejectionCooldown.recordRejection(
      driverId,
      normalizedTripId,
      payload.reason,
    );
    this.driverQueue.removeTripFromDriver(driverId, normalizedTripId);

    const offer = this.offerManager.getOffer(driverId);
    if (offer && tripIdsEqual(offer.tripId, normalizedTripId)) {
      this.offerManager.handleReject(this.server, driverId, normalizedTripId);
    } else if (this.driverState.canReceiveOffers(driverId)) {
      this.offerManager.offerNextTrip(this.server, driverId);
    }

    return { ok: true };
  }

  private shouldIgnoreRejection(
    driverId: string | number,
    tripId: TripId,
  ): boolean {
    if (this.driverState.isAssigneeForTrip(driverId, tripId)) {
      return true;
    }

    if (this.driverState.isOnTrip(driverId)) {
      return true;
    }

    const acceptance = this.acceptanceCache.get(tripId);
    if (acceptance && String(acceptance.driverId) === String(driverId)) {
      return true;
    }

    const participants = this.tripParticipants.get(tripId);
    if (
      participants?.driverId &&
      String(participants.driverId) === String(driverId)
    ) {
      return true;
    }

    return false;
  }

  @SubscribeMessage(EVENTS.UPDATE_FARE)
  async handleUpdateFare(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      tripId: number | string;
      userId?: string | number;
      drivers?: (string | number)[];
    },
  ): Promise<SocketAck> {
    this.logger.log(
      `Received ${EVENTS.UPDATE_FARE} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );

    const tripId = normalizeTripId(payload?.tripId);
    const userId = this.resolveUserId(client, payload?.userId);

    if (!userId) {
      return { ok: false, message: 'User not registered' };
    }
    if (!tripId) {
      return { ok: false, message: 'Invalid tripId' };
    }

    if (this.tripRequestTimeout.isTerminal(tripId)) {
      return {
        ok: false,
        message: 'Trip is no longer eligible for fare updates.',
        tripId,
      };
    }

    const participants = this.tripParticipants.get(tripId);
    if (
      participants?.userId !== undefined &&
      String(participants.userId) !== String(userId)
    ) {
      return { ok: false, message: 'User not assigned to this trip', tripId };
    }

    this.logger.log(
      `[UPDATE_FARE]\n\nTrip:\n${tripId}\n\nVerifying updated trip with backend...`,
    );

    // Bypass cache so we see the post-patch status immediately.
    const snapshot = await this.backendApi.fetchTripOfferSnapshot(tripId);

    if (snapshot.status !== TRIP_STATUS.REQUESTED) {
      this.logger.warn(
        `[UPDATE_FARE] Trip ${tripId} not eligible — status ${snapshot.status ?? 'unknown'}`,
      );
      return {
        ok: false,
        message: 'Trip is no longer eligible for fare updates.',
        tripId,
      };
    }

    this.logger.log(
      `[UPDATE_FARE]\n\nTrip verified\n\nStatus:\n${snapshot.status}\n\nStarting new offer cycle...`,
    );

    this.logger.log(
      `[RejectionCooldown]\n\nClearing rejection history\n\nTrip:\n${tripId}`,
    );
    this.rejectionCooldown.clearAllForTrip(tripId);

    this.tripParticipants.setUser(tripId, userId);
    this.connectionManager.joinUserToTripRoom(this.server, userId, tripId);

    // Drivers already viewing this trip get a fresh INCOMING_TRIP (same payload shape).
    // Queue entries and background timers are not modified.
    this.offerManager.reemitActiveOffersForTrip(this.server, tripId);

    const drivers = Array.isArray(payload.drivers) ? payload.drivers : [];
    if (drivers.length > 0) {
      this.logger.log(
        `[UPDATE_FARE]\nRe-running driver matching...\nDrivers: [${drivers.join(', ')}]`,
      );
      for (const driverId of drivers) {
        await this.offerManager.dispatchTripToDriver(
          this.server,
          driverId,
          tripId,
          { context: 'UPDATE_FARE' },
        );
      }
    }

    return {
      ok: true,
      tripId,
      message: 'Fare update processed successfully.',
    };
  }

  @SubscribeMessage(EVENTS.TRIP_CANCELLED_BY_USER)
  async handleTripCancelledByUser(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      tripId: number | string;
      userId?: string | number;
      reason?: string;
      tag?: string;
    },
  ): Promise<SocketAck> {
    this.logger.log(
      `Received ${EVENTS.TRIP_CANCELLED_BY_USER} from socket ${client.id} with payload: ${JSON.stringify(payload)}`,
    );

    const tripId = normalizeTripId(payload?.tripId);
    const userId = this.resolveUserId(client, payload?.userId);

    if (!userId) {
      return { ok: false, message: 'User not registered' };
    }
    if (!tripId) {
      return { ok: false, message: 'Invalid tripId' };
    }

    const result = await this.tripLifecycle.processUserLifecycle(
      this.server,
      client,
      {
        event: EVENTS.TRIP_CANCELLED_BY_USER,
        status: TRIP_STATUS.CANCELLED_BY_USER,
        tripId,
        userId,
        reason: payload.reason,
        broadcastPayload: {
          tripId,
          userId,
          message: 'Trip cancelled by user.',
          ...(payload.reason !== undefined && { reason: payload.reason }),
          ...(payload.tag !== undefined && { tag: payload.tag }),
        },
        context: 'socket-cancelled-by-user',
      },
    );

    if (result.ok) {
      this.clearAcceptanceCache(tripId);
    }

    return result;
  }
}
