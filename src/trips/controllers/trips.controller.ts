import {
  BadRequestException,
  Controller,
  Post,
  Body,
  Logger,
  Res,
  HttpCode,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiBody } from '@nestjs/swagger';
import { DriverQueueService } from '../services/driver-queue.service';
import { OfferManagerService } from '../services/offer-manager.service';
import { ConnectionManagerService } from '../services/connection-manager.service';
import { LocationCacheService } from '../services/location-cache.service';
import { TripParticipantsService } from '../services/trip-participants.service';
import { TripEventEmitterService } from '../services/trip-event-emitter.service';
import { DriverStateService } from '../services/driver-state.service';
import { TripRejectionCooldownService } from '../services/trip-rejection-cooldown.service';
import { TripAcceptanceCacheService } from '../services/trip-acceptance-cache.service';
import { TripRequestTimeoutService } from '../services/trip-request-timeout.service';
import {
  DriverArrivedDto,
  NotifyNewTripDto,
  TripStatusUpdateDto,
} from '../dto/trip.dto';
import { SharedSecretGuard } from '../auth/shared-secret.guard';
import { TripId, tripIdsEqual } from '../utils/trip-id.util';
import { EVENTS } from '../../config/events.constant';
import { TripsGateway } from '../gateways/trips.gateway';
import { TripStatusRegistryService } from '../services/trip-status-registry.service';

const STATUS = {
  REQUESTED: 1,
  ACCEPTED: 2,
  REVOKED: 3,
  STARTED: 4,
  COMPLETED: 5,
  CANCELLED_BY_USER: 6,
  CANCELLED_BY_DRIVER: 7,
  REQUEST_TIMEOUT: 8,
};

const STATUS_LABELS: Record<number, string> = {
  [STATUS.REQUESTED]: 'REQUESTED',
  [STATUS.ACCEPTED]: 'ACCEPTED',
  [STATUS.REVOKED]: 'REVOKED',
  [STATUS.STARTED]: 'STARTED',
  [STATUS.COMPLETED]: 'COMPLETED',
  [STATUS.CANCELLED_BY_USER]: 'CANCELLED_BY_USER',
  [STATUS.CANCELLED_BY_DRIVER]: 'CANCELLED_BY_DRIVER',
  [STATUS.REQUEST_TIMEOUT]: 'REQUEST_TIMEOUT',
};

@ApiTags('Trips')
@Controller()
export class TripsController {
  private readonly logger = new Logger(TripsController.name);

  constructor(
    private readonly driverQueue: DriverQueueService,
    private readonly offerManager: OfferManagerService,
    private readonly connectionManager: ConnectionManagerService,
    private readonly locationCache: LocationCacheService,
    private readonly tripParticipants: TripParticipantsService,
    private readonly tripEventEmitter: TripEventEmitterService,
    private readonly driverState: DriverStateService,
    private readonly rejectionCooldown: TripRejectionCooldownService,
    private readonly acceptanceCache: TripAcceptanceCacheService,
    private readonly tripRequestTimeout: TripRequestTimeoutService,
    private readonly tripsGateway: TripsGateway,
    private readonly statusRegistry: TripStatusRegistryService,
  ) {}

  private clearTripTrackingState(tripId: TripId) {
    this.locationCache.clear(tripId);
    this.tripParticipants.clear(tripId);
    this.rejectionCooldown.clearAllForTrip(tripId);
    this.acceptanceCache.clear(tripId);
    this.logger.log(`Cleared tracking state for trip ${tripId}`);
  }

  @Post('notify-new-trip')
  @ApiOperation({
    summary: 'Notify drivers about a new trip',
    description:
      'Called by the main backend when a new trip is created. ' +
      "Adds the trip to each eligible driver's queue and, if the driver has no active offer, " +
      'immediately emits an INCOMING_TRIP socket event with a 60-second screen timer.',
  })
  @ApiBody({ type: NotifyNewTripDto })
  @ApiResponse({
    status: 200,
    description: 'Trip queued successfully',
    schema: { example: { ok: true } },
  })
  notifyNewTrip(@Body() payload: NotifyNewTripDto, @Res() res: Response) {
    this.logger.log(
      `[notify-new-trip] Received payload: ${JSON.stringify(payload)}`,
    );
    const { tripId, drivers, userId, queueIfNotReady } = payload;
    const io = this.tripsGateway.server;

    if (userId) {
      this.tripParticipants.setUser(tripId, userId);
      this.logger.log(
        `[notify-new-trip] Registered user ${userId} as participant for trip ${tripId}`,
      );
    }

    if (userId && io) {
      this.connectionManager.joinUserToTripRoom(io, userId, tripId);
      this.logger.log(
        `[notify-new-trip] ${this.tripEventEmitter.getRoomDebugInfo(io, tripId)}`,
      );
    }

    this.logger.log(
      `[notify-new-trip] Trip ${tripId} → notifying ${drivers.length} driver(s): [${drivers.join(', ')}]`,
    );

    if (!io) {
      this.logger.warn(
        `[notify-new-trip] Socket.IO server not ready for trip ${tripId}. Drivers will catch up on login.`,
      );
      return res.json({ ok: true });
    }

    // Each notify is a new offer cycle (including post–fare-update redispatches).
    // Clear rejection history for this trip so previously rejected drivers can be re-offered.
    // Drivers who already have this trip queued keep their existing entry unchanged.
    const alreadyQueued = this.driverQueue.getDriversWithTrip(tripId);
    this.logger.log(
      `[notify-new-trip] Trip ${tripId} — new offer cycle` +
        (alreadyQueued.length > 0
          ? ` (${alreadyQueued.length} driver(s) already queued; entries left unchanged)`
          : ''),
    );
    this.rejectionCooldown.clearAllForTrip(tripId);
    this.statusRegistry.reset(tripId);

    // Read before dispatching, for PHP's delivery log (and its push to
    // disconnected drivers). Older PHP ignores the field.
    const delivery = Object.fromEntries(
      drivers.map((driverId) => [
        String(driverId),
        this.deliveryState(driverId, tripId),
      ]),
    );

    // Dispatch skips a driver who is not registered yet. Queued here, the offer
    // goes out from the recovery step when they register.
    if (queueIfNotReady) {
      for (const driverId of drivers) {
        const state = delivery[String(driverId)];
        if (state === 'not_ready' || state === 'disconnected') {
          this.driverQueue.ensureTripInQueue(driverId, tripId);
        }
      }
    }

    drivers.forEach((driverId) => {
      if (delivery[String(driverId)] === 'disconnected') {
        this.offerManager.markPushedByPhp(driverId, tripId);
      }
      void this.offerManager.dispatchTripToDriver(io, driverId, tripId, {
        context: 'notify-new-trip',
      });
    });

    return res.json({ ok: true, delivery });
  }

  /** Whether an offer for this trip can go to the driver right now. */
  private deliveryState(
    driverId: string | number,
    tripId: TripId,
  ): 'on_trip' | 'disconnected' | 'not_ready' | 'busy' | 'connected' {
    if (this.driverState.isOnTrip(driverId)) return 'on_trip';
    if (!this.connectionManager.getDriverSocketId(driverId)) {
      return 'disconnected';
    }
    if (!this.driverState.canReceiveOffers(driverId)) return 'not_ready';
    const offer = this.offerManager.getOffer(driverId);
    if (offer && !tripIdsEqual(offer.tripId, tripId)) return 'busy';
    return 'connected';
  }

  @Post('driver-arrived')
  @HttpCode(200)
  @UseGuards(SharedSecretGuard)
  @ApiOperation({
    summary: 'Tell the customer and driver that the driver has arrived',
    description:
      'Called by the main backend after it records the first arrival at pickup ' +
      'or drop. Emits DRIVER_ARRIVED_PICKUP / DRIVER_ARRIVED_DROP with the same ' +
      'body to the trip room (customer and assigned driver). Trip status does ' +
      'not change.',
  })
  @ApiBody({ type: DriverArrivedDto })
  @ApiResponse({
    status: 200,
    description: 'Accepted (offline apps refetch the trip on reconnect)',
    schema: { example: { ok: true } },
  })
  driverArrived(@Body() payload: DriverArrivedDto) {
    const { tripId, milestone, driverId, userId } = payload;
    const event =
      milestone === 'arrived_pickup'
        ? EVENTS.DRIVER_ARRIVED_PICKUP
        : EVENTS.DRIVER_ARRIVED_DROP;
    const io = this.tripsGateway.server;

    if (!io) {
      this.logger.error('[driver-arrived] Socket.IO server is not initialized');
      return { ok: false, message: 'Socket server not ready' };
    }

    if (this.tripRequestTimeout.isTerminal(tripId)) {
      this.logger.log(
        `[driver-arrived] Trip ${tripId} is terminal — ignoring ${event}`,
      );
      return { ok: true, duplicate: true };
    }

    // Remembered so later room events still reach both after a server restart.
    if (driverId) {
      this.tripParticipants.setDriver(tripId, driverId);
    }
    if (userId) {
      this.tripParticipants.setUser(tripId, userId);
    }

    // Joins both online participants to the room, so one room emit reaches
    // each of them exactly once.
    this.tripEventEmitter.emitToTripRoom(
      io,
      tripId,
      event,
      { ...payload, event },
      'driver-arrived',
      { driverId, userId },
    );

    return { ok: true };
  }

  @Post('trip-status-update')
  @ApiOperation({
    summary: 'Update trip status and emit socket events',
    description:
      'Called by the main backend to transition a trip through its lifecycle. ' +
      'Status codes: 2=ACCEPTED (joins rooms, emits TRIP_ACCEPTED + TRIP_ACCEPTED_BY_OTHER_DRIVER, cleans queues), ' +
      '3=REVOKED (cleans queues, emits TRIP_REVOKED), ' +
      '4=STARTED (emits TRIP_STARTED to room), ' +
      '5=COMPLETED (emits TRIP_COMPLETED to room), ' +
      '6=CANCELLED_BY_USER (cleans queues, emits TRIP_CANCELLED_BY_USER), ' +
      '7=CANCELLED_BY_DRIVER (emits TRIP_CANCELLED_BY_DRIVER), ' +
      '8=REQUEST_TIMEOUT (notifies user TRIP_REQUEST_TIMEOUT, cleans all state).',
  })
  @ApiBody({ type: TripStatusUpdateDto })
  @ApiResponse({
    status: 200,
    description: 'Status updated successfully',
    schema: { example: { ok: true } },
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid status code',
    schema: { example: { ok: false, message: 'Invalid status code: 99' } },
  })
  tripStatusUpdate(@Body() payload: TripStatusUpdateDto) {
    this.logger.log(
      `[trip-status-update] Received payload: ${JSON.stringify(payload)}`,
    );
    try {
      const { tripId, status, driverId, userId } = payload;
      const io = this.tripsGateway.server;
      const statusCode = Number(status);
      const statusLabel = STATUS_LABELS[statusCode] ?? `UNKNOWN(${statusCode})`;

      this.logger.log(
        `[trip-status-update] Processing ${statusLabel} for trip ${tripId} (driverId=${driverId ?? 'n/a'}, userId=${userId ?? 'n/a'})`,
      );

      if (!io) {
        this.logger.error(
          '[trip-status-update] Socket.IO server is not initialized in TripsGateway',
        );
        return { ok: false, message: 'Socket server not ready' };
      }

      if (this.tripRequestTimeout.isTerminal(tripId)) {
        this.logger.log(
          `[trip-status-update] Trip ${tripId} is terminal — ignoring status ${statusCode}`,
        );
        return { ok: true, duplicate: true };
      }

      if (!(statusCode in STATUS_LABELS) || statusCode === STATUS.REQUESTED) {
        throw new BadRequestException({
          ok: false,
          message: `Invalid status code: ${statusCode}`,
        });
      }

      // R5: PHP calls this endpoint from inside the PATCH that a socket handler
      // sent, so the same change used to be broadcast twice; late or repeated
      // callbacks also sent the customer backwards (TRIP_STARTED after
      // TRIP_COMPLETED). PHP's update itself is never refused here; only the
      // repeated broadcast is skipped.
      const gate = this.statusRegistry.checkRemoteUpdate(tripId, statusCode);
      if (!gate.broadcast) {
        this.logger.log(
          `[trip-status-update] Not broadcasting ${statusLabel} for trip ${tripId}: ${gate.reason}`,
        );
        return { ok: true, duplicate: true };
      }

      if (driverId) {
        this.tripParticipants.setDriver(tripId, driverId);
      }
      if (userId) {
        this.tripParticipants.setUser(tripId, userId);
      }

      switch (statusCode) {
        case STATUS.ACCEPTED: {
          // Snapshot the pool before offers are cleared so the other drivers
          // holding this trip can still be notified.
          const poolDriverIds = this.tripEventEmitter.getTripPoolDriverIds(
            tripId,
            this.offerManager.getDriverIdsWithActiveOfferForTrip(tripId),
          );
          if (driverId) {
            this.driverState.setOnTrip(driverId, tripId);
            this.acceptanceCache.set({ tripId, driverId });
          }
          this.rejectionCooldown.clearAllForTrip(tripId);
          const acceptPayload = { tripId, driverId };
          this.tripEventEmitter.emitToTripRoom(
            io,
            tripId,
            EVENTS.TRIP_ACCEPTED,
            acceptPayload,
            'trip-status-update:ACCEPTED',
            { driverId, userId },
          );
          if (driverId) {
            this.tripEventEmitter.emitAcceptedByOtherDrivers(
              io,
              tripId,
              driverId,
              'trip-status-update:ACCEPTED',
              { poolDriverIds },
            );
          }
          this.offerManager.clearAllOffersForTrip(io, tripId, driverId);
          break;
        }
        case STATUS.REVOKED: {
          const poolDriverIds = this.tripEventEmitter.getTripPoolDriverIds(
            tripId,
            this.offerManager.getDriverIdsWithActiveOfferForTrip(tripId),
          );
          this.driverQueue.removeTripFromAllDrivers(tripId);
          this.offerManager.clearAllOffersForTrip(io, tripId);
          this.acceptanceCache.clear(tripId);
          this.rejectionCooldown.clearAllForTrip(tripId);
          this.tripEventEmitter.emitToTripRoom(
            io,
            tripId,
            EVENTS.TRIP_REVOKED,
            { tripId },
            'trip-status-update:REVOKED',
            { driverId, userId },
          );
          this.tripEventEmitter.emitToPoolDrivers(
            io,
            tripId,
            EVENTS.TRIP_REVOKED,
            { tripId },
            'trip-status-update:REVOKED',
            { poolDriverIds, excludeDriverIds: driverId ? [driverId] : [] },
          );
          break;
        }
        case STATUS.STARTED: {
          this.rejectionCooldown.clearAllForTrip(tripId);
          this.tripEventEmitter.emitToTripRoom(
            io,
            tripId,
            EVENTS.TRIP_STARTED,
            { tripId, driverId },
            'trip-status-update:STARTED',
            { driverId, userId },
          );
          break;
        }
        case STATUS.COMPLETED: {
          if (driverId) {
            this.driverState.setOnline(driverId);
          }
          this.tripEventEmitter.emitToTripRoom(
            io,
            tripId,
            EVENTS.TRIP_COMPLETED,
            { tripId },
            'trip-status-update:COMPLETED',
            { driverId, userId },
          );
          this.clearTripTrackingState(tripId);
          break;
        }
        case STATUS.CANCELLED_BY_USER: {
          // Pool snapshot taken before queues are cleared — drivers still
          // showing the offer must be told the search ended.
          const poolDriverIds = this.tripEventEmitter.getTripPoolDriverIds(
            tripId,
            this.offerManager.getDriverIdsWithActiveOfferForTrip(tripId),
          );
          if (driverId) {
            this.driverState.setOnline(driverId);
          }
          this.driverQueue.removeTripFromAllDrivers(tripId);
          this.offerManager.clearAllOffersForTrip(io, tripId);
          this.tripEventEmitter.emitTripCancelledByUser(
            io,
            tripId,
            { tripId, ...(userId !== undefined && { userId }) },
            'trip-status-update:CANCELLED_BY_USER',
            { driverId, userId, poolDriverIds },
          );
          this.clearTripTrackingState(tripId);
          break;
        }
        case STATUS.CANCELLED_BY_DRIVER: {
          if (driverId) {
            this.driverState.setOnline(driverId);
          }
          this.tripEventEmitter.emitToTripRoom(
            io,
            tripId,
            EVENTS.TRIP_CANCELLED_BY_DRIVER,
            { tripId },
            'trip-status-update:CANCELLED_BY_DRIVER',
            { driverId, userId },
          );
          this.clearTripTrackingState(tripId);
          break;
        }
        case STATUS.REQUEST_TIMEOUT: {
          this.tripRequestTimeout.handleRequestTimeout(io, tripId, userId);
          break;
        }
        default: {
          throw new BadRequestException({
            ok: false,
            message: `Invalid status code: ${statusCode}`,
          });
        }
      }

      this.statusRegistry.recordBroadcast(tripId, statusCode);
      this.logger.log(
        `[trip-status-update] Completed ${statusLabel} for trip ${tripId}`,
      );
      return { ok: true };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      const err = error as Error;
      this.logger.error(
        `[trip-status-update] Error: ${err.message}`,
        err.stack,
      );
      return {
        ok: false,
        message: 'Internal server error processing status update',
      };
    }
  }
}
