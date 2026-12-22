import { OfferManagerService } from './offer-manager.service';
import { DriverQueueService } from './driver-queue.service';
import { ConnectionManagerService } from './connection-manager.service';
import { DriverStateService } from './driver-state.service';
import { TripRejectionCooldownService } from './trip-rejection-cooldown.service';
import { BackendApiService } from './backend-api.service';
import { TripEventEmitterService } from './trip-event-emitter.service';
import { TRIP_STATUS } from '../../config/app.config';

/** Offer push for an online driver whose socket is down (QA 1460 lock-screen run). */
describe('OfferManagerService offer push when the driver has no socket', () => {
  let service: OfferManagerService;
  let driverQueue: DriverQueueService;
  let socketId: string | undefined;
  let sendTripOfferPush: jest.Mock;
  let emit: jest.Mock;
  let io: import('socket.io').Server;

  beforeEach(() => {
    jest.useFakeTimers();
    driverQueue = new DriverQueueService();
    socketId = undefined;
    emit = jest.fn();
    io = {
      to: jest.fn().mockReturnValue({ emit }),
    } as unknown as import('socket.io').Server;
    sendTripOfferPush = jest.fn().mockResolvedValue(true);
    service = new OfferManagerService(
      driverQueue,
      {
        getDriverSocketId: jest.fn(() => socketId),
      } as unknown as ConnectionManagerService,
      new DriverStateService(),
      {
        isHidden: jest.fn().mockReturnValue(false),
        recordRejection: jest.fn(),
      } as unknown as TripRejectionCooldownService,
      {
        fetchTripStatus: jest.fn().mockResolvedValue(TRIP_STATUS.REQUESTED),
        sendTripOfferPush,
      } as unknown as BackendApiService,
      { emitToTripRoom: jest.fn() } as unknown as TripEventEmitterService,
    );
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('sends one push per driver and trip, and none while the socket is up', async () => {
    driverQueue.addTripToDriver(98, 1460);

    await service.advanceToNextOffer(io, 98, 'test');
    await service.advanceToNextOffer(io, 98, 'test');
    expect(emit).not.toHaveBeenCalled();
    expect(sendTripOfferPush).toHaveBeenCalledTimes(1);
    expect(sendTripOfferPush).toHaveBeenCalledWith(
      expect.objectContaining({
        driverId: '98',
        tripId: 1460,
        screenTimeout: 60,
      }),
    );

    socketId = 'socket-98';
    await service.advanceToNextOffer(io, 98, 'reconnect');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(sendTripOfferPush).toHaveBeenCalledTimes(1);
  });

  it('leaves the first push to PHP, and takes over after that window', async () => {
    driverQueue.addTripToDriver(98, 1460);
    service.markPushedByPhp(98, 1460);

    await service.advanceToNextOffer(io, 98, 'test');
    expect(sendTripOfferPush).not.toHaveBeenCalled();

    jest.advanceTimersByTime(61_000);
    await service.advanceToNextOffer(io, 98, 'test');
    expect(sendTripOfferPush).toHaveBeenCalledTimes(1);
  });
});
