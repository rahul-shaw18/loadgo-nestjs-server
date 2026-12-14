import { BackendApiService } from './backend-api.service';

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
