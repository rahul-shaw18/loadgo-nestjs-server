import { Response } from 'express';
import { TripsController } from './trips.controller';

describe('notify-new-trip delivery state', () => {
  function run(opts: {
    onTrip?: string[];
    sockets?: Record<string, string>;
    offers?: Record<string, number>;
  }) {
    const controller = new TripsController(
      { getDriversWithTrip: () => [] } as never,
      {
        getOffer: (id: unknown) => {
          const tripId = opts.offers?.[String(id)];
          return tripId === undefined ? null : { tripId };
        },
        dispatchTripToDriver: () => Promise.resolve('added'),
        markPushedByPhp: () => undefined,
      } as never,
      {
        getDriverSocketId: (id: unknown) => opts.sockets?.[String(id)],
        joinUserToTripRoom: () => undefined,
      } as never,
      {} as never,
      { setUser: () => undefined } as never,
      {} as never,
      {
        isOnTrip: (id: unknown) => (opts.onTrip ?? []).includes(String(id)),
        canReceiveOffers: (id: unknown) => String(id) !== '6',
      } as never,
      { clearAllForTrip: () => undefined } as never,
      {} as never,
      {} as never,
      { server: {} } as never,
      { reset: () => undefined } as never,
    );
    const json = jest.fn<void, [{ delivery: Record<string, string> }]>();
    controller.notifyNewTrip(
      { tripId: 50, drivers: [1, 2, 3, 4, 5, 6] } as never,
      { json } as unknown as Response,
    );
    return json.mock.calls[0][0];
  }

  it('reports each driver as connected, disconnected, busy or on a trip', () => {
    const { delivery } = run({
      onTrip: ['4'],
      sockets: { '1': 'a', '3': 'c', '4': 'd', '5': 'e', '6': 'f' },
      offers: { '3': 49, '5': 50 },
    });
    expect(delivery).toEqual({
      '1': 'connected',
      '2': 'disconnected',
      '3': 'busy',
      '4': 'on_trip',
      '5': 'connected',
      '6': 'not_ready',
    });
  });
});
