import { Response } from 'express';
import { DriverQueueService } from '../services/driver-queue.service';
import { TripsController } from './trips.controller';

describe('notify-new-trip with queueIfNotReady', () => {
  const run = (queueIfNotReady: boolean | undefined, ready: boolean) => {
    const queue = new DriverQueueService();
    const mock = (value: object) => value as never;
    const controller = new TripsController(
      queue,
      mock({
        dispatchTripToDriver: jest.fn().mockResolvedValue('skipped'),
        getOffer: () => null,
        markPushedByPhp: jest.fn(),
      }),
      mock({ getDriverSocketId: () => (ready ? 'socket' : undefined) }),
      mock({}),
      mock({}),
      mock({}),
      mock({ isOnTrip: () => false, canReceiveOffers: () => ready }),
      mock({ clearAllForTrip: jest.fn() }),
      mock({}),
      mock({}),
      mock({ server: {} }),
      mock({ reset: jest.fn() }),
    );
    const res = { json: jest.fn() } as unknown as Response;
    controller.notifyNewTrip({ tripId: 7, drivers: [5], queueIfNotReady }, res);
    return queue.getQueueSize(5);
  };

  it('keeps the offer for a driver who has not registered yet', () => {
    expect(run(true, false)).toBe(1);
  });

  it('changes nothing for callers that do not ask', () => {
    expect(run(undefined, false)).toBe(0);
  });
});
