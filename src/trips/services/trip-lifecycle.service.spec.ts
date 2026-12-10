import { TripLifecycleService } from './trip-lifecycle.service';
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
import { TripRequestTimeoutService } from './trip-request-timeout.service';
import { TripStatusRegistryService } from './trip-status-registry.service';
import { TRIP_STATUS } from '../../config/app.config';
import { EVENTS } from '../../config/events.constant';

describe('TripLifecycleService', () => {
  let service: TripLifecycleService;
  let driverState: DriverStateService;
  let tripParticipants: TripParticipantsService;
  let acceptanceCache: TripAcceptanceCacheService;
  let backendApi: jest.Mocked<
    Pick<BackendApiService, 'updateTripStatus' | 'fetchTripStatus' | 'fetchTripSnapshot'>
  >;
  let registry: TripStatusRegistryService;
  let emitToTripRoom: jest.Mock;
  let offerManager: jest.Mocked<
    Pick<
      OfferManagerService,
      'clearAllOffersForTrip' | 'getDriverIdsWithActiveOfferForTrip'
    >
  >;
  let lifecycleLock: jest.Mocked<Pick<TripLifecycleLockService, 'tryAcquire' | 'release'>>;

  const io = {} as any;
  const client = {
    id: 'socket-1',
    rooms: new Set(['trip_882']),
  } as any;

  beforeEach(() => {
    driverState = new DriverStateService();
    tripParticipants = new TripParticipantsService();
    acceptanceCache = new TripAcceptanceCacheService();

    backendApi = {
      updateTripStatus: jest.fn().mockResolvedValue(true),
      fetchTripStatus: jest.fn().mockResolvedValue(TRIP_STATUS.ACCEPTED),
      fetchTripSnapshot: jest
        .fn()
        .mockResolvedValue({ status: TRIP_STATUS.REQUESTED, driverId: null, fare: null }),
    };
    registry = new TripStatusRegistryService();
    emitToTripRoom = jest.fn();

    offerManager = {
      clearAllOffersForTrip: jest.fn(),
      getDriverIdsWithActiveOfferForTrip: jest.fn().mockReturnValue([]),
    };

    lifecycleLock = {
      tryAcquire: jest.fn().mockReturnValue(true),
      release: jest.fn(),
    };

    service = new TripLifecycleService(
      {
        tripRoom: jest.fn().mockReturnValue('trip_882'),
        leaveTripRoom: jest.fn(),
        joinSocketToTripRoom: jest.fn(),
      } as unknown as ConnectionManagerService,
      tripParticipants,
      { clear: jest.fn() } as unknown as LocationCacheService,
      offerManager as unknown as OfferManagerService,
      {
        emitToTripRoom,
        emitTripCancelledByUser: jest.fn(),
        getTripPoolDriverIds: jest.fn().mockReturnValue([]),
        getRoomDebugInfo: jest.fn().mockReturnValue('room-debug'),
      } as unknown as TripEventEmitterService,
      backendApi as unknown as BackendApiService,
      driverState,
      lifecycleLock as unknown as TripLifecycleLockService,
      {
        clearAttempt: jest.fn(),
      } as unknown as PendingTerminalService,
      {
        clearDisconnectFlag: jest.fn(),
      } as unknown as DriverDisconnectTrackerService,
      acceptanceCache,
      {
        clearAllForTrip: jest.fn(),
      } as unknown as import('./trip-rejection-cooldown.service').TripRejectionCooldownService,
      {
        isTerminal: jest.fn().mockReturnValue(false),
      } as unknown as TripRequestTimeoutService,
      registry,
    );
  });

  it('clears driver on_trip state when user cancels an accepted trip', async () => {
    const tripId = 882;
    const driverId = 93;
    const userId = 7;

    tripParticipants.setDriver(tripId, driverId);
    tripParticipants.setUser(tripId, userId);
    driverState.setOnTrip(driverId, tripId);
    acceptanceCache.set({ tripId, driverId });

    const result = await service.processUserLifecycle(io, client, {
      event: EVENTS.TRIP_CANCELLED_BY_USER,
      status: TRIP_STATUS.CANCELLED_BY_USER,
      tripId,
      userId,
      broadcastPayload: { tripId, userId },
      context: 'test-cancelled-by-user',
    });

    expect(result.ok).toBe(true);
    expect(driverState.canReceiveOffers(driverId)).toBe(true);
    expect(driverState.getActiveTripId(driverId)).toBeNull();
    expect(acceptanceCache.get(tripId)).toBeNull();
    expect(offerManager.clearAllOffersForTrip).toHaveBeenCalledWith(
      io,
      tripId,
      driverId,
    );
  });

  it('clears driver on_trip state even when trip participants were already cleared', async () => {
    const tripId = 882;
    const driverId = 93;
    const userId = 7;

    tripParticipants.setUser(tripId, userId);
    driverState.setOnTrip(driverId, tripId);

    const result = await service.processUserLifecycle(io, client, {
      event: EVENTS.TRIP_CANCELLED_BY_USER,
      status: TRIP_STATUS.CANCELLED_BY_USER,
      tripId,
      userId,
      broadcastPayload: { tripId, userId },
      context: 'test-cancelled-by-user-no-participants',
    });

    expect(result.ok).toBe(true);
    expect(driverState.canReceiveOffers(driverId)).toBe(true);
    expect(driverState.getActiveTripId(driverId)).toBeNull();
  });

  describe('status transitions (R6/R7)', () => {
    const driverStart = (tripId = 882, driverId = '93') =>
      service.processDriverLifecycle(io, client, {
        event: EVENTS.TRIP_STARTED,
        status: TRIP_STATUS.STARTED,
        tripId,
        driverId,
        lat: '1',
        lng: '2',
        broadcastPayload: { tripId },
        context: 'test-start',
      });

    it('refuses to start a trip the customer already cancelled (was ok:true)', async () => {
      backendApi.fetchTripStatus.mockResolvedValue(TRIP_STATUS.CANCELLED_BY_USER);
      const result = await driverStart();
      expect(result.ok).toBe(false);
      expect(result.code).toBe('TRIP_STATE_CONFLICT');
      expect(result.status).toBe(TRIP_STATUS.CANCELLED_BY_USER);
      expect(backendApi.updateTripStatus).not.toHaveBeenCalled();
    });

    it('treats a repeated start as a duplicate without writing to PHP', async () => {
      backendApi.fetchTripStatus.mockResolvedValue(TRIP_STATUS.STARTED);
      const result = await driverStart();
      expect(result).toMatchObject({ ok: true, duplicate: true });
      expect(backendApi.updateTripStatus).not.toHaveBeenCalled();
    });

    it('holds back the PHP callback while its own PATCH is in flight, then broadcasts once', async () => {
      let inFlightDuringPatch = false;
      backendApi.updateTripStatus.mockImplementation(async () => {
        inFlightDuringPatch = !registry.checkRemoteUpdate(882, TRIP_STATUS.STARTED).broadcast;
        return true;
      });
      const result = await driverStart();
      expect(result.ok).toBe(true);
      expect(inFlightDuringPatch).toBe(true);
      expect(emitToTripRoom).toHaveBeenCalledTimes(1);
      expect(registry.checkRemoteUpdate(882, TRIP_STATUS.STARTED).broadcast).toBe(false);
    });

    it('tells a losing driver the trip was taken and leaves the cache alone', async () => {
      backendApi.fetchTripSnapshot.mockResolvedValue({
        status: TRIP_STATUS.ACCEPTED,
        driverId: '55',
        fare: null,
      });
      const result = await service.processAcceptLifecycle(io, client, {
        tripId: 882,
        driverId: '93',
        broadcastPayload: { tripId: 882 },
        context: 'test-accept',
      });
      expect(result).toMatchObject({ ok: false, code: 'TRIP_TAKEN' });
      expect(acceptanceCache.get(882)).toBeNull();
      expect(backendApi.updateTripStatus).not.toHaveBeenCalled();
    });

    it('lets the same driver repeat an accept PHP already applied', async () => {
      backendApi.fetchTripSnapshot.mockResolvedValue({
        status: TRIP_STATUS.ACCEPTED,
        driverId: '93',
        fare: null,
      });
      const result = await service.processAcceptLifecycle(io, client, {
        tripId: 882,
        driverId: '93',
        broadcastPayload: { tripId: 882 },
        context: 'test-accept',
      });
      expect(result).toMatchObject({ ok: true, duplicate: true });
    });

    it('reports a cancel on an expired trip as done, with the real status', async () => {
      backendApi.fetchTripStatus.mockResolvedValue(TRIP_STATUS.REQUEST_TIMEOUT);
      const result = await service.processUserLifecycle(io, client, {
        event: EVENTS.TRIP_CANCELLED_BY_USER,
        status: TRIP_STATUS.CANCELLED_BY_USER,
        tripId: 882,
        userId: 7,
        broadcastPayload: { tripId: 882 },
        context: 'test-cancel',
      });
      expect(result).toMatchObject({ ok: true, duplicate: true, status: 8 });
      expect(backendApi.updateTripStatus).not.toHaveBeenCalled();
    });
  });
});
