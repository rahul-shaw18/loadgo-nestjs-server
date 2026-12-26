/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/unbound-method -- test doubles */
import { OfferManagerService } from './offer-manager.service';
import { DriverQueueService } from './driver-queue.service';
import { ConnectionManagerService } from './connection-manager.service';
import { DriverStateService } from './driver-state.service';
import { TripRejectionCooldownService } from './trip-rejection-cooldown.service';
import { BackendApiService } from './backend-api.service';
import { TripEventEmitterService } from './trip-event-emitter.service';
import { TRIP_STATUS } from '../../config/app.config';
import { EVENTS } from '../../config/events.constant';

describe('OfferManagerService — fare update redispath', () => {
  let service: OfferManagerService;
  let driverQueue: DriverQueueService;
  let driverState: DriverStateService;
  let rejectionCooldown: TripRejectionCooldownService;
  let emit: jest.Mock;
  let io: import('socket.io').Server;

  beforeEach(() => {
    jest.useFakeTimers();
    driverQueue = new DriverQueueService();
    driverState = new DriverStateService();
    rejectionCooldown = new TripRejectionCooldownService();
    emit = jest.fn();
    io = {
      to: jest.fn().mockReturnValue({ emit }),
    } as unknown as import('socket.io').Server;

    service = new OfferManagerService(
      driverQueue,
      {
        getDriverSocketId: jest.fn().mockReturnValue('socket-72'),
      } as unknown as ConnectionManagerService,
      driverState,
      rejectionCooldown,
      {
        fetchTripStatus: jest.fn().mockResolvedValue(TRIP_STATUS.REQUESTED),
      } as unknown as BackendApiService,
      {
        emitToTripRoom: jest.fn(),
      } as unknown as TripEventEmitterService,
    );
  });

  afterEach(() => {
    rejectionCooldown.onModuleDestroy();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('re-emits INCOMING_TRIP for an active offer without fare or timer mutation', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    const firstExpire = driverQueue.getQueueEntry(72, 1183)!.bgExpireAt;
    await service.advanceToNextOffer(io, 72, 'test');
    emit.mockClear();

    service.reemitActiveOffersForTrip(io, 1183);

    expect(driverQueue.getQueueTripIds(72)).toEqual([1183]);
    expect(driverQueue.getQueueEntry(72, 1183)?.bgExpireAt).toBe(firstExpire);
    expect(emit).toHaveBeenCalledWith(
      EVENTS.INCOMING_TRIP,
      expect.objectContaining({
        tripId: 1183,
        screenTimeout: 60,
      }),
    );
    expect((emit.mock.calls[0] as unknown[])[1]).not.toHaveProperty('fare');
  });

  it('re-adds a previously rejected driver after cooldown reset', async () => {
    rejectionCooldown.recordRejection(72, 1183);
    expect(rejectionCooldown.isHidden(72, 1183)).toBe(true);

    rejectionCooldown.clearAllForTrip(1183);
    expect(rejectionCooldown.isHidden(72, 1183)).toBe(false);
    expect(rejectionCooldown.getRejectionCount(72, 1183)).toBe(0);

    const result = await service.dispatchTripToDriver(io, 72, 1183, {
      context: 'UPDATE_FARE',
    });

    expect(result).toBe('added');
    expect(emit).toHaveBeenCalledWith(
      EVENTS.INCOMING_TRIP,
      expect.objectContaining({
        tripId: 1183,
        screenTimeout: 60,
      }),
    );
  });

  it('leaves an existing queue entry unchanged when redispatched', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    const firstExpire = driverQueue.getQueueEntry(72, 1183)!.bgExpireAt;

    jest.advanceTimersByTime(60_000);
    const result = await service.dispatchTripToDriver(io, 72, 1183, {
      context: 'notify-new-trip',
    });

    expect(result).toBe('exists');
    expect(driverQueue.getQueueTripIds(72)).toEqual([1183]);
    expect(driverQueue.getQueueEntry(72, 1183)?.bgExpireAt).toBe(firstExpire);
  });

  it('sends exactly one INCOMING_TRIP per fare update (F10/R8, was two)', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    await service.advanceToNextOffer(io, 72, 'test');
    emit.mockClear();

    // gateway UPDATE_FARE order: re-emit active offers, then dispatch the list
    service.reemitActiveOffersForTrip(io, 1183);
    await service.dispatchTripToDriver(io, 72, 1183, {
      context: 'UPDATE_FARE',
    });
    // PHP's notify-new-trip on a fare raise
    await service.dispatchTripToDriver(io, 72, 1183, {
      context: 'notify-new-trip',
    });

    const offers = emit.mock.calls.filter(
      ([event]) => event === EVENTS.INCOMING_TRIP,
    );
    expect(offers).toHaveLength(1);
    expect(offers[0][1]).toMatchObject({ tripId: 1183, screenTimeout: 60 });
  });

  it('includes an absolute expiry and the server clock in INCOMING_TRIP', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    await service.advanceToNextOffer(io, 72, 'test');
    const payload = emit.mock.calls[0][1];
    expect(payload.offerExpiresAt - payload.serverNow).toBe(60_000);
  });

  it('keeps the original window when the driver reconnects mid-offer (R8)', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    await service.advanceToNextOffer(io, 72, 'test');
    const firstExpiry = emit.mock.calls[0][1].offerExpiresAt;

    jest.advanceTimersByTime(20_000);
    service.onDriverDisconnect(72);
    driverState.setOnline(72);
    emit.mockClear();
    await service.recoverPendingOffersOnRegister(io, 72, 'socket-new');

    const payload = emit.mock.calls[0][1];
    expect(payload.offerExpiresAt).toBe(firstExpiry);
    expect(payload.screenTimeout).toBe(40);
  });

  it('offers again with a fresh window when it ran out while the driver was away', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    await service.advanceToNextOffer(io, 72, 'test');

    service.onDriverDisconnect(72);
    jest.advanceTimersByTime(70_000);
    driverState.setOnline(72);
    emit.mockClear();
    await service.recoverPendingOffersOnRegister(io, 72, 'socket-new');

    expect(emit.mock.calls[0][1]).toMatchObject({
      tripId: 1183,
      screenTimeout: 60,
    });
  });

  it('starts the decline-style cooldown when an offer is ignored', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    await service.advanceToNextOffer(io, 72, 'test');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(rejectionCooldown.isHidden(72, 1183)).toBe(true);
    expect(rejectionCooldown.getRejectionCount(72, 1183)).toBe(1);
  });

  it('re-sends the showing offer to a new socket after a flap (R10)', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    await service.advanceToNextOffer(io, 72, 'test');
    emit.mockClear();

    // new socket registers while the old one is still counted alive
    await service.recoverPendingOffersOnRegister(io, 72, 'socket-new');

    expect(io.to).toHaveBeenLastCalledWith('socket-new');
    expect(emit).toHaveBeenCalledWith(
      EVENTS.INCOMING_TRIP,
      expect.objectContaining({ tripId: 1183 }),
    );
  });

  it('runs one queue walk at a time per driver (R9)', async () => {
    driverQueue.ensureTripInQueue(72, 1183);
    driverQueue.ensureTripInQueue(72, 1190);
    await Promise.all([
      service.advanceToNextOffer(io, 72, 'a'),
      service.advanceToNextOffer(io, 72, 'b'),
    ]);
    await jest.advanceTimersByTimeAsync(0);
    const offers = emit.mock.calls.filter(
      ([event]) => event === EVENTS.INCOMING_TRIP,
    );
    expect(offers).toHaveLength(1);
  });
});
