#!/usr/bin/env node
/**
 * Smoke test for DRIVER_ARRIVED_* on a deployed realtime server. TEST only.
 *
 *   SOCKET_URL=https://socket-test.loadgo.in TRIP_ID=999000001 \
 *     node scripts/smoke-driver-arrived.mjs
 *
 * Connects as customer and driver, POSTs /driver-arrived for both milestones
 * and checks that each socket gets each event exactly once. It does not call
 * PHP or change any trip.
 *
 * Optional env: USER_ID, DRIVER_ID (default: made-up ids — a real id takes over
 * that account's socket on the server until it reconnects),
 * NEST_SHARED_SECRET, USER_TOKEN, DRIVER_TOKEN (sent as socket auth).
 */
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { io } from 'socket.io-client';

const env = process.env;
const url = (env.SOCKET_URL ?? '').replace(/\/+$/, '');
if (!url) {
  console.error('SOCKET_URL is required, e.g. https://socket-test.loadgo.in');
  process.exit(2);
}
if (
  /(^|\/\/)socket\.loadgo\.in|loadgo-nestjs-server\.onrender\.com/.test(url)
) {
  console.error('Refusing to run against the LIVE socket server.');
  process.exit(2);
}

const tripId = Number(env.TRIP_ID ?? 999000001);
const userId = Number(env.USER_ID ?? 999000002);
const driverId = Number(env.DRIVER_ID ?? 999000003);
assert.ok(tripId > 0 && userId > 0 && driverId > 0, 'ids must be numbers > 0');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sockets = [];

async function connect(name, token, event, payload) {
  const socket = io(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    ...(token && { auth: { token } }),
  });
  sockets.push(socket);
  const received = [];
  socket.onAny((e, data) => received.push({ event: e, data }));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${name}: connect timeout`)),
      15000,
    );
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(new Error(`${name}: ${err.message}`));
    });
  });
  // tripId + skipTripRestore: the server joins the room without asking PHP.
  const ack = await socket
    .timeout(15000)
    .emitWithAck(event, { ...payload, skipTripRestore: true });
  assert.equal(
    ack?.ok,
    true,
    `${name}: register refused ${JSON.stringify(ack)}`,
  );
  console.log(`${name} connected and registered`);
  return { name, socket, received, event, payload };
}

async function run() {
  const parties = [
    await connect('customer', env.USER_TOKEN, 'REGISTER_USER', {
      userId,
      tripId,
    }),
    await connect('driver', env.DRIVER_TOKEN, 'REGISTER_DRIVER', {
      driverId,
      tripId,
    }),
  ];

  for (const milestone of ['arrived_pickup', 'arrived_drop']) {
    const event = `DRIVER_${milestone.toUpperCase()}`;
    const now = Date.now();
    const body = {
      tripId,
      userId,
      driverId,
      milestone,
      event,
      stage: milestone,
      arrivedAtMs: now,
      statusTimestampsMs: { [milestone]: now },
      waitingConfig: { freeWaitMinutes: 10, waitRatePerMin: 3 },
      waiting: { enabled: true, charge: 0 },
      server_now_ms: now,
    };
    const res = await fetch(`${url}/driver-arrived`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.NEST_SHARED_SECRET && {
          'X-LoadGo-Secret': env.NEST_SHARED_SECRET,
        }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    assert.ok(
      res.ok,
      `POST /driver-arrived → HTTP ${res.status} ${text}` +
        (res.status === 404 ? ' (is this build deployed?)' : ''),
    );
    assert.equal(JSON.parse(text).ok, true, text);

    const got = (p) => p.received.filter((r) => r.event === event);
    const deadline = Date.now() + 8000;
    while (parties.some((p) => !got(p).length) && Date.now() < deadline) {
      await sleep(100);
    }
    await sleep(500); // catch a duplicate delivery

    for (const party of parties) {
      const events = got(party);
      assert.equal(
        events.length,
        1,
        `${party.name}: ${event} x${events.length}`,
      );
      assert.ok(
        isDeepStrictEqual(events[0].data, body),
        `${party.name}: payload differs ${JSON.stringify(events[0].data)}`,
      );
      console.log(`PASS ${party.name} received ${event}`);
    }
  }

  // Drop the test trip from the server's memory.
  for (const { socket, event, payload } of parties) {
    await socket
      .timeout(5000)
      .emitWithAck(event, { ...payload, tripId: null, skipTripRestore: true });
  }
}

try {
  await run();
  console.log('OK');
} catch (err) {
  console.error(`FAIL ${err.message}`);
  process.exitCode = 1;
} finally {
  sockets.forEach((socket) => socket.disconnect());
}
