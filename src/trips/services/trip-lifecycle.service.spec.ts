import type { Server, Socket } from 'socket.io';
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
    Pick<
      BackendApiService,
      | 'updateTripStatus'
      | 'updateTripStatusDetailed'
      | 'fetchTripStatus'
      | 'fetchTripSnapshot'
      | 'invalidateTripCache'
    >
  >;
  let registry: TripStatusRegistryService;
  let emitToTripRoom: jest.Mock;
  let offerManager: jest.Mocked<
    Pick<
      OfferManagerService,
      'clearAllOffersForTrip' | 'getDriverIdsWithActiveOfferForTrip'
    >
  >;
  let pendingTerminal: { clearAttempt: jest.Mock; recordAttempt: jest.Mock };
  let lifecycleLock: jest.Mocked<
    Pick<TripLifecycleLockService, 'tryAcquire' | 'release'>
  >;

  const io = {} as unknown as Server;
  const client = {
    id: 'socket-1',
    rooms: new Set(['trip_882']),
  } as unknown as Socket;

  beforeEach(() => {
    driverState = new DriverStateService();
    tripParticipants = new TripParticipantsService();
    acceptanceCache = new TripAcceptanceCacheService();

    backendApi = {
      updateTripStatus: jest.fn().mockResolvedValue(true),
      invalidateTripCache: jest.fn(),
      // The driver path asks for the details; plain boolean mocks still work.
      updateTripStatusDetailed: jest.fn(async (params) => ({
        ok: await backendApi.updateTripStatus(params),
      })),
      fetchTripStatus: jest.fn().mockResolvedValue(TRIP_STATUS.ACCEPTED),
      // Follows the status mock unless a test names the driver.
      fetchTripSnapshot: jest.fn(async (tripId) => ({
        status: await backendApi.fetchTripStatus(tripId),
        driverId: null,
        fare: null,
      })),
    };
    registry = new TripStatusRegistryService();
    emitToTripRoom = jest.fn();

    offerManager = {
      clearAllOffersForTrip: jest.fn(),
      getDriverIdsWithActiveOfferForTrip: jest.fn().mockReturnValue([]),
    };

    pendingTerminal = { clearAttempt: jest.fn(), recordAttempt: jest.fn() };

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
      pendingTerminal as unknown as PendingTerminalService,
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

  // getLiveTripData.php?tripId= also returns finished trips.
  it.each([
    ['start of a cancelled trip', 6, TRIP_STATUS.STARTED, false],
    ['complete of an expired trip', 8, TRIP_STATUS.COMPLETED, false],
    ['start of a completed trip', 5, TRIP_STATUS.STARTED, false],
    ['repeated complete', 5, TRIP_STATUS.COMPLETED, true],
    ['repeated start', 4, TRIP_STATUS.STARTED, true],
    ['start of an assigned trip', 2, TRIP_STATUS.STARTED, false],
  ])('%s: status %i → %i', async (_name, current, target, duplicate) => {
    backendApi.fetchTripStatus.mockResolvedValue(current);
    backendApi.updateTripStatus.mockResolvedValue(false);

    const result = await service.processDriverLifecycle(io, client, {
      event: EVENTS.TRIP_STARTED,
      status: target,
      tripId: 882,
      driverId: '93',
      broadcastPayload: { tripId: 882 },
      context: 'test-finished-trip',
    });

    expect(result.duplicate === true).toBe(duplicate);
    expect(result.ok).toBe(duplicate);
    expect(backendApi.updateTripStatus).toHaveBeenCalledTimes(
      duplicate ? 0 : 1,
    );
  });

  it('does not report an accept as done on a completed trip', async () => {
    backendApi.fetchTripStatus.mockResolvedValue(TRIP_STATUS.COMPLETED);
    backendApi.updateTripStatus.mockResolvedValue(false);

    const result = await service.processAcceptLifecycle(io, client, {
      tripId: 882,
      driverId: '93',
      broadcastPayload: { tripId: 882 },
      context: 'test-accept-finished',
    });

    expect(result.ok).toBe(false);
  });

  describe('driver start/complete refused by the backend', () => {
    const tooFar = {
      ok: false,
      rejection: {
        httpStatus: 400,
        errorCode: 'TOO_FAR',
        message:
          'You need to reach the pickup location to update this trip status',
        distanceMeters: 640,
        maxDistanceMeters: 200,
      },
    };

    beforeEach(() => {
      backendApi.fetchTripStatus.mockResolvedValue(TRIP_STATUS.ACCEPTED);
    });

    it('keeps the old message and adds the PHP details to a refused start', async () => {
      backendApi.updateTripStatusDetailed.mockResolvedValue(tooFar);

      const result = await service.processDriverLifecycle(io, client, {
        event: EVENTS.TRIP_STARTED,
        status: TRIP_STATUS.STARTED,
        tripId: 882,
        driverId: '93',
        broadcastPayload: { tripId: 882 },
        context: 'test-too-far',
      });

      expect(result).toEqual({
        ok: false,
        message: 'Backend rejected status update',
        retryComplete: false,
        tripId: 882,
        errorCode: 'TOO_FAR',
        backendMessage:
          'You need to reach the pickup location to update this trip status',
        distanceMeters: 640,
        maxDistanceMeters: 200,
        backendStatus: 400,
      });
    });

    it('a refused complete still asks for a retry, with the details', async () => {
      backendApi.fetchTripStatus.mockResolvedValue(TRIP_STATUS.STARTED);
      backendApi.updateTripStatusDetailed.mockResolvedValue(tooFar);

      const result = await service.processDriverLifecycle(io, client, {
        event: EVENTS.TRIP_COMPLETED,
        status: TRIP_STATUS.COMPLETED,
        tripId: 882,
        driverId: '93',
        broadcastPayload: { tripId: 882 },
        context: 'test-too-far-complete',
        terminal: true,
      });

      expect(result.ok).toBe(false);
      expect(result.message).toBe('Backend rejected status update');
      expect(result.retryComplete).toBe(true);
      expect(result.errorCode).toBe('TOO_FAR');
      expect(result.distanceMeters).toBe(640);
    });

    it('a named refusal on complete does not block the driver from rejoining', async () => {
      backendApi.fetchTripStatus.mockResolvedValue(TRIP_STATUS.STARTED);
      backendApi.updateTripStatusDetailed.mockResolvedValue(tooFar);

      await service.processDriverLifecycle(io, client, {
        event: EVENTS.TRIP_COMPLETED,
        status: TRIP_STATUS.COMPLETED,
        tripId: 882,
        driverId: '93',
        broadcastPayload: { tripId: 882 },
        context: 'test-no-block',
        terminal: true,
      });

      expect(pendingTerminal.recordAttempt).not.toHaveBeenCalled();
    });

    it('an unexplained refusal on complete still records the attempt', async () => {
      backendApi.fetchTripStatus.mockResolvedValue(TRIP_STATUS.STARTED);
      backendApi.updateTripStatusDetailed.mockResolvedValue({ ok: false });

      await service.processDriverLifecycle(io, client, {
        event: EVENTS.TRIP_COMPLETED,
        status: TRIP_STATUS.COMPLETED,
        tripId: 882,
        driverId: '93',
        broadcastPayload: { tripId: 882 },
        context: 'test-block',
        terminal: true,
      });

      expect(pendingTerminal.recordAttempt).toHaveBeenCalledWith('93', 882, 5);
    });

    it('a refusal with no usable body is the same ack as before', async () => {
      backendApi.updateTripStatusDetailed.mockResolvedValue({
        ok: false,
        rejection: { httpStatus: 502 },
      });

      const result = await service.processDriverLifecycle(io, client, {
        event: EVENTS.TRIP_STARTED,
        status: TRIP_STATUS.STARTED,
        tripId: 882,
        driverId: '93',
        broadcastPayload: { tripId: 882 },
        context: 'test-garbage',
      });

      expect(result).toEqual({
        ok: false,
        message: 'Backend rejected status update',
        retryComplete: false,
        tripId: 882,
        backendStatus: 502,
      });
    });

    it('a successful start is unchanged and passes the OTP on', async () => {
      const result = await service.processDriverLifecycle(io, client, {
        event: EVENTS.TRIP_STARTED,
        status: TRIP_STATUS.STARTED,
        tripId: 882,
        driverId: '93',
        otp: '4821',
        lat: '22.5',
        lng: '88.3',
        broadcastPayload: { tripId: 882 },
        context: 'test-ok',
      });

      expect(result).toEqual({ ok: true, tripId: 882 });
      expect(backendApi.updateTripStatusDetailed).toHaveBeenCalledWith(
        expect.objectContaining({ otp: '4821', lat: '22.5', lng: '88.3' }),
      );
    });
  });
  it.each([
    [
      TRIP_STATUS.CANCELLED_BY_USER,
      'Trip unavailable. It was cancelled or has expired.',
    ],
    [
      TRIP_STATUS.REQUEST_TIMEOUT,
      'Trip unavailable. It was cancelled or has expired.',
    ],
    [TRIP_STATUS.REQUESTED, 'Could not accept the trip. Please try again.'],
    [null, 'Could not accept the trip. Please try again.'],
  ])(
    'words a refused accept by the trip status (%s)',
    async (status, message) => {
      backendApi.fetchTripStatus.mockResolvedValue(status as never);
      backendApi.updateTripStatus.mockResolvedValue(false);

      const ack = await service.processAcceptLifecycle(io, client, {
        tripId: 901,
        driverId: '88',
        context: 'test',
      } as never);

      expect(ack).toEqual({ ok: false, message });
    },
  );

  it('does not word a refused accept from the status cached before it', async () => {
    let cached = true;
    backendApi.invalidateTripCache.mockImplementation(() => {
      cached = false;
    });
    backendApi.fetchTripStatus.mockImplementation(() =>
      Promise.resolve(
        cached ? TRIP_STATUS.REQUESTED : TRIP_STATUS.CANCELLED_BY_USER,
      ),
    );
    backendApi.updateTripStatus.mockResolvedValue(false);

    const ack = await service.processAcceptLifecycle(io, client, {
      tripId: 902,
      driverId: '88',
      context: 'test',
    } as never);

    expect(ack).toEqual({
      ok: false,
      message: 'Trip unavailable. It was cancelled or has expired.',
    });
  });

  it('tells the second driver of a tie that another driver took the trip', async () => {
    const locks = new TripLifecycleLockService();
    lifecycleLock.tryAcquire.mockImplementation((id) => locks.tryAcquire(id));
    lifecycleLock.release.mockImplementation((id) => locks.release(id));
    let accepted = false;
    backendApi.fetchTripStatus.mockImplementation(() =>
      Promise.resolve(accepted ? TRIP_STATUS.ACCEPTED : 1),
    );
    backendApi.updateTripStatus.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      accepted = true;
      return true;
    });
    const accept = (driverId: string) =>
      service.processAcceptLifecycle(io, client, {
        tripId: 882,
        driverId,
        broadcastPayload: { tripId: 882 },
        context: 'test-tie',
      });

    const [first, second] = await Promise.all([accept('93'), accept('94')]);

    expect(first.ok).toBe(true);
    expect(second).toEqual({
      ok: false,
      message: 'Trip already accepted by another driver',
      code: 'TRIP_TAKEN',
    });
    expect(backendApi.updateTripStatus).toHaveBeenCalledTimes(1);
  });

  it('holds back the PHP callback while its own PATCH is in flight', async () => {
    let inFlightDuringPatch = false;
    backendApi.updateTripStatus.mockImplementation(() => {
      inFlightDuringPatch = !registry.checkRemoteUpdate(
        882,
        TRIP_STATUS.STARTED,
      ).broadcast;
      return Promise.resolve(true);
    });

    const result = await service.processDriverLifecycle(io, client, {
      event: EVENTS.TRIP_STARTED,
      status: TRIP_STATUS.STARTED,
      tripId: 882,
      driverId: '93',
      lat: '1',
      lng: '2',
      broadcastPayload: { tripId: 882 },
      context: 'test-start',
    });

    expect(result.ok).toBe(true);
    expect(inFlightDuringPatch).toBe(true);
    expect(emitToTripRoom).toHaveBeenCalledTimes(1);
  });

  it('refuses a driver PHP says lost the trip, even with nothing cached', async () => {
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

  it('reports a cancel on an expired trip as done', async () => {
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
