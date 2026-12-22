/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unnecessary-type-assertion -- test doubles */
import { TripsGateway } from './trips.gateway';
import { TRIP_STATUS } from '../../config/app.config';

/**
 * Re-offer after a rejection cooldown (QA trip 1462): one failed PHP lookup
 * must not drop the trip, and a driver who is briefly unable to take offers
 * is retried instead of skipped.
 */
describe('TripsGateway re-offer after cooldown', () => {
  const make = (statuses: Array<number | null>, canReceive: boolean[]) => {
    const gateway = Object.create(TripsGateway.prototype) as any;
    const fetchTripStatus = jest.fn();
    statuses.forEach((s) => fetchTripStatus.mockResolvedValueOnce(s));
    fetchTripStatus.mockResolvedValue(statuses[statuses.length - 1]);
    const canReceiveOffers = jest.fn();
    canReceive.forEach((c) => canReceiveOffers.mockReturnValueOnce(c));
    canReceiveOffers.mockReturnValue(canReceive[canReceive.length - 1]);
    gateway.backendApi = { fetchTripStatus };
    gateway.driverState = { canReceiveOffers };
    gateway.driverQueue = {
      upsertTripToDriver: jest.fn().mockReturnValue('added'),
    };
    gateway.offerManager = {
      hasOffer: jest.fn().mockReturnValue(false),
      offerNextTrip: jest.fn(),
    };
    gateway.server = {};
    gateway.logger = { log: jest.fn(), warn: jest.fn() };
    return gateway;
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const run = async (gateway: any, ...args: unknown[]) => {
    const p = gateway.handleRejectionCooldownExpired(...args);
    await jest.runAllTimersAsync();
    await p;
  };

  it('retries a failed status lookup and re-offers when the trip is still searching', async () => {
    const gateway = make([null, TRIP_STATUS.REQUESTED], [true]);
    await run(gateway, '98', 1462);
    expect(gateway.backendApi.fetchTripStatus).toHaveBeenCalledTimes(2);
    expect(gateway.offerManager.offerNextTrip).toHaveBeenCalledWith({}, '98');
  });

  it('re-queues when the status stays unknown (offer-time validation decides)', async () => {
    const gateway = make([null], [true]);
    await run(gateway, '98', 1462);
    expect(gateway.backendApi.fetchTripStatus).toHaveBeenCalledTimes(3);
    expect(gateway.driverQueue.upsertTripToDriver).toHaveBeenCalledWith(
      '98',
      1462,
    );
  });

  it('does not re-offer a trip that has ended', async () => {
    const gateway = make([8], [true]);
    await run(gateway, '98', 1462);
    expect(gateway.offerManager.offerNextTrip).not.toHaveBeenCalled();
  });

  it('retries later when the driver cannot take offers yet', async () => {
    const gateway = make([TRIP_STATUS.REQUESTED], [false, true]);
    await run(gateway, '98', 1462);
    expect(gateway.driverState.canReceiveOffers).toHaveBeenCalledTimes(2);
    expect(gateway.offerManager.offerNextTrip).toHaveBeenCalledTimes(1);
  });
});
