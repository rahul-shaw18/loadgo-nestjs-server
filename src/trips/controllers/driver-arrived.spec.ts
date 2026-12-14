import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { io, Socket } from 'socket.io-client';
import { TripsModule } from '../trips.module';
import { BackendApiService } from '../services/backend-api.service';
import { DisconnectGraceService } from '../services/disconnect-grace.service';
import { TripRequestTimeoutService } from '../services/trip-request-timeout.service';
import { EVENTS } from '../../config/events.constant';

/**
 * Real HTTP server, ValidationPipe (as in main.ts) and Socket.IO clients.
 * Only the PHP API is faked.
 */
describe('POST /driver-arrived', () => {
  const tripId = 500;
  const userId = 45;
  const driverId = 67;

  let app: INestApplication;
  let url: string;
  let sockets: Socket[];
  const savedEnv = { ...process.env };

  const backendApi = {
    fetchTripStatus: jest.fn().mockResolvedValue(null),
    fetchUserActiveTrip: jest.fn().mockResolvedValue(null),
    fetchDriverActiveTrip: jest.fn().mockResolvedValue(null),
  };

  const body = (milestone: 'arrived_pickup' | 'arrived_drop') => ({
    tripId,
    userId,
    driverId,
    milestone,
    event: `DRIVER_${milestone.toUpperCase()}`,
    stage: milestone,
    arrivedAt: '2026-12-15 10:00:00',
    arrivedAtMs: 1797309000000,
    statusTimestampsMs: { assigned: 1797308000000, [milestone]: 1797309000000 },
    waitingConfig: {
      freeWaitMinutes: 10,
      waitRatePerMin: 3,
      maxWaitChargeMinutes: null,
      cancellationFeeAfterArrival: 50,
      snapshotAt: '2026-12-15 09:40:00',
    },
    waiting: { enabled: true, state: 'loading', charge: 0, final: false },
    server_now: '2026-12-15T10:00:00+05:30',
    server_now_ms: 1797309000000,
  });

  const post = (payload: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}/driver-arrived`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });

  const wait = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Connected socket that records every DRIVER_ARRIVED_* it receives. */
  async function connect(register?: { event: string; payload: object }) {
    const socket = io(url, { transports: ['websocket'], forceNew: true });
    sockets.push(socket);
    const received: [string, unknown][] = [];
    socket.onAny((event: string, payload: unknown) => {
      if (event.startsWith('DRIVER_ARRIVED_')) received.push([event, payload]);
    });
    await new Promise<void>((resolve) => socket.on('connect', resolve));
    if (register) {
      await socket.emitWithAck(register.event, register.payload);
    }
    return { socket, received };
  }

  // Registered without a trip id: neither is in the trip room yet.
  const connectUser = (id = userId) =>
    connect({ event: EVENTS.REGISTER_USER, payload: { userId: id } });
  const connectDriver = (id = driverId) =>
    connect({ event: EVENTS.REGISTER_DRIVER, payload: { driverId: id } });

  beforeEach(async () => {
    delete process.env.NEST_SHARED_SECRET;
    delete process.env.REST_AUTH_MODE;
    sockets = [];

    const moduleRef = await Test.createTestingModule({
      imports: [TripsModule],
    })
      .overrideProvider(BackendApiService)
      .useValue(backendApi)
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.listen(0);
    const server = app.getHttpServer() as Server;
    const { port } = server.address() as AddressInfo;
    url = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    const grace = app.get(DisconnectGraceService);
    sockets.forEach((socket) => socket.disconnect());
    await app.close();
    // A driver disconnect starts a 30 s cleanup timer; stop it so Jest exits.
    [driverId, 68].forEach((id) => grace.cancelDriverCleanup(id));
    process.env = { ...savedEnv };
  });

  it.each([
    ['arrived_pickup', EVENTS.DRIVER_ARRIVED_PICKUP],
    ['arrived_drop', EVENTS.DRIVER_ARRIVED_DROP],
  ] as const)(
    '%s: customer and driver each get %s once, payload intact',
    async (milestone, event) => {
      const user = await connectUser();
      const driver = await connectDriver();
      const otherUser = await connectUser(46);
      const otherDriver = await connectDriver(68);

      const res = await post(body(milestone));
      await wait();

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ ok: true });
      expect(user.received).toEqual([[event, body(milestone)]]);
      expect(driver.received).toEqual([[event, body(milestone)]]);
      expect(otherUser.received).toEqual([]);
      expect(otherDriver.received).toEqual([]);
    },
  );

  it('delivers once to sockets already in the trip room', async () => {
    const user = await connect({
      event: EVENTS.REGISTER_USER,
      payload: { userId, tripId, skipTripRestore: true },
    });
    const driver = await connect({
      event: EVENTS.REGISTER_DRIVER,
      payload: { driverId, tripId, skipTripRestore: true },
    });

    await post(body('arrived_pickup'));
    await wait();

    expect(user.received).toHaveLength(1);
    expect(driver.received).toHaveLength(1);
  });

  it('accepts when nobody is connected (apps refetch later)', async () => {
    const res = await post(body('arrived_pickup'));

    expect(res.status).toBe(200);
  });

  it('derives the event from the milestone and drops unknown fields', async () => {
    const user = await connectUser();

    await post({
      tripId,
      userId,
      milestone: 'arrived_drop',
      event: 'TRIP_COMPLETED',
      surprise: 'x',
    });
    await wait();

    expect(user.received).toEqual([
      [
        EVENTS.DRIVER_ARRIVED_DROP,
        {
          tripId,
          userId,
          milestone: 'arrived_drop',
          event: EVENTS.DRIVER_ARRIVED_DROP,
        },
      ],
    ]);
  });

  it('passes a null waitingConfig (trip without a snapshot)', async () => {
    const user = await connectUser();

    await post({ ...body('arrived_pickup'), waitingConfig: null });
    await wait();

    expect(user.received[0][1]).toHaveProperty('waitingConfig', null);
  });

  it.each([
    ['missing tripId', { milestone: 'arrived_pickup' }],
    ['text tripId', { tripId: '500', milestone: 'arrived_pickup' }],
    ['missing milestone', { tripId }],
    ['unknown milestone', { tripId, milestone: 'arrived_moon' }],
  ])('rejects %s with 400', async (_name, payload) => {
    const res = await post(payload);

    expect(res.status).toBe(400);
  });

  it('ignores a trip whose request already timed out', async () => {
    const user = await connectUser();
    jest
      .spyOn(app.get(TripRequestTimeoutService), 'isTerminal')
      .mockReturnValue(true);

    const res = await post(body('arrived_pickup'));
    await wait();

    await expect(res.json()).resolves.toEqual({ ok: true, duplicate: true });
    expect(user.received).toEqual([]);
  });

  describe('X-LoadGo-Secret', () => {
    const secret = 'test-secret';

    it.each([
      ['no header', {}],
      ['wrong header', { 'X-LoadGo-Secret': 'nope' }],
    ] as [string, Record<string, string>][])(
      'log mode (default when a secret is set) still accepts %s',
      async (_name, headers) => {
        process.env.NEST_SHARED_SECRET = secret;

        const res = await post(body('arrived_pickup'), headers);

        expect(res.status).toBe(200);
      },
    );

    it('enforce mode accepts only the right secret', async () => {
      process.env.NEST_SHARED_SECRET = secret;
      process.env.REST_AUTH_MODE = 'enforce';
      const payload = body('arrived_pickup');

      expect((await post(payload)).status).toBe(403);
      expect(
        (await post(payload, { 'X-LoadGo-Secret': 'test-secreX' })).status,
      ).toBe(403);
      expect((await post(payload, { 'X-LoadGo-Secret': secret })).status).toBe(
        200,
      );
    });

    it('never applies to the existing endpoints', async () => {
      process.env.NEST_SHARED_SECRET = secret;
      process.env.REST_AUTH_MODE = 'enforce';

      const res = await fetch(`${url}/trip-status-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tripId, status: 4 }),
      });

      expect(res.ok).toBe(true);
    });
  });
});
