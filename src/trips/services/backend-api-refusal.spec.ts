import { BackendApiService } from './backend-api.service';
import { TRIP_STATUS } from '../../config/app.config';

describe('BackendApiService refused start/complete', () => {
  const run = async (status: number, body: string, tripStatus: number) => {
    const service = Object.create(BackendApiService.prototype) as any;
    service.refusals = new Map();
    service.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    service.buildHeaders = () => ({});
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status,
      text: async () => body,
    }) as any;
    const ok = await service.updateTripStatus({ tripId: 7, status: tripStatus, lat: '1', lng: '2' });
    return { ok, reason: service.takeRefusal(7) };
  };
  const refused = JSON.stringify({ message: 'You need to reach the drop location to complete the trip' });

  it('keeps the reason of a 400', async () => {
    expect(await run(400, refused, TRIP_STATUS.COMPLETED)).toEqual({
      ok: false,
      reason: 'You need to reach the drop location to complete the trip',
    });
  });

  it('keeps the OTP lock reason of a 429', async () => {
    const r = await run(429, JSON.stringify({ message: 'Too many wrong OTP attempts.' }), TRIP_STATUS.STARTED);
    expect(r.reason).toBe('Too many wrong OTP attempts.');
  });

  it('hides our own failures (401, 500)', async () => {
    expect((await run(401, refused, TRIP_STATUS.STARTED)).reason).toBeUndefined();
    expect((await run(500, refused, TRIP_STATUS.COMPLETED)).reason).toBeUndefined();
  });
});
