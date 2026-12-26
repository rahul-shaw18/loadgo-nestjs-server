import {
  BackendApiService,
  extractBackendRejection,
} from './backend-api.service';

/** getLiveTripData.php reads ?tripId= — with ?id= finished trips were never found. */
describe('BackendApiService trip lookup', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  let service: BackendApiService;

  const requestedUrl = () => new URL(fetchSpy.mock.calls[0][0] as string);

  beforeEach(() => {
    service = new BackendApiService();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ tripId: 500, status: 5, amount: '420' }],
          }),
        ),
      ),
    );
  });

  afterEach(() => fetchSpy.mockRestore());

  it('fetchTripStatus sends tripId', async () => {
    await expect(service.fetchTripStatus(500)).resolves.toBe(5);

    expect(requestedUrl().pathname).toMatch(/getLiveTripData\.php$/);
    expect(requestedUrl().searchParams.get('tripId')).toBe('500');
  });

  it('fetchTripOfferSnapshot sends tripId', async () => {
    await expect(service.fetchTripOfferSnapshot(500)).resolves.toEqual({
      status: 5,
      fare: 420,
    });

    expect(requestedUrl().searchParams.get('tripId')).toBe('500');
  });

  it('encodes the trip id', async () => {
    await service.fetchTripStatus('5&driverId=1');

    expect(requestedUrl().searchParams.get('tripId')).toBe('5&driverId=1');
    expect(requestedUrl().searchParams.get('driverId')).toBeNull();
  });
});

describe('BackendApiService status update refusals', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  const service = new BackendApiService();
  const start = {
    tripId: 9,
    status: 4,
    driverId: '3',
    lat: '22.5',
    lng: '88.3',
  };
  const answer = (status: number, body: string) =>
    fetchSpy.mockImplementation(() =>
      Promise.resolve(new Response(body, { status })),
    );

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });
  afterEach(() => fetchSpy.mockRestore());

  it('returns the TOO_FAR details from the 400 body', async () => {
    answer(
      400,
      JSON.stringify({
        status: 'error',
        code: 400,
        errorCode: 'TOO_FAR',
        message:
          'You need to reach the pickup location to update this trip status',
        distanceMeters: 1234,
        maxDistanceMeters: 200,
      }),
    );

    await expect(service.updateTripStatusDetailed(start)).resolves.toEqual({
      ok: false,
      rejection: {
        httpStatus: 400,
        errorCode: 'TOO_FAR',
        message:
          'You need to reach the pickup location to update this trip status',
        distanceMeters: 1234,
        maxDistanceMeters: 200,
      },
    });
    await expect(service.updateTripStatus(start)).resolves.toBe(false);
  });

  it.each([
    ['html', '<html>502 Bad Gateway</html>'],
    ['empty', ''],
    ['an array', '[1,2]'],
    ['null', 'null'],
  ])('keeps only the status for %s', async (_n, body) => {
    answer(502, body);
    await expect(service.updateTripStatusDetailed(start)).resolves.toEqual({
      ok: false,
      rejection: { httpStatus: 502 },
    });
  });

  it('sends the OTP with a start and not when there is none', async () => {
    answer(200, JSON.stringify({ status: 'success' }));
    await service.updateTripStatusDetailed({ ...start, otp: '4821' });
    expect(JSON.parse(fetchSpy.mock.calls[0][1]?.body as string)).toEqual({
      id: 9,
      status: 4,
      lat: '22.5',
      lng: '88.3',
      otp: '4821',
    });
    await service.updateTripStatusDetailed(start);
    expect(
      JSON.parse(fetchSpy.mock.calls[1][1]?.body as string),
    ).not.toHaveProperty('otp');
  });

  it('success is { ok: true } and the boolean wrapper is true', async () => {
    answer(200, JSON.stringify({ status: 'success' }));
    await expect(service.updateTripStatusDetailed(start)).resolves.toEqual({
      ok: true,
    });
    await expect(service.updateTripStatus(start)).resolves.toBe(true);
  });

  it('a 200 with an error body is a refusal with details', async () => {
    answer(200, JSON.stringify({ status: 'error', errorCode: 'TOO_FAR' }));
    await expect(service.updateTripStatusDetailed(start)).resolves.toEqual({
      ok: false,
      rejection: { errorCode: 'TOO_FAR' },
    });
  });

  it('missing coordinates never reach PHP', async () => {
    await expect(
      service.updateTripStatusDetailed({ tripId: 9, status: 4 }),
    ).resolves.toEqual({ ok: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('extractBackendRejection', () => {
  it('drops wrongly typed fields one by one', () => {
    expect(
      extractBackendRejection(
        {
          errorCode: 'too far',
          message: 42,
          distanceMeters: '640',
          maxDistanceMeters: -5,
        },
        400,
      ),
    ).toEqual({ httpStatus: 400 });
    expect(
      extractBackendRejection({ errorCode: 'TOO_FAR', distanceMeters: NaN }),
    ).toEqual({ errorCode: 'TOO_FAR' });
  });

  it('caps a very long message', () => {
    expect(
      extractBackendRejection({ message: 'x'.repeat(5000) }).message,
    ).toHaveLength(300);
  });
});
