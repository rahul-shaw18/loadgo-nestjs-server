import {
  LIVE_BACKEND_URL,
  TEST_BACKEND_URL,
  resolveBackendEnv,
} from './environment';

describe('resolveBackendEnv', () => {
  it('uses LIVE for branch main', () => {
    const r = resolveBackendEnv({ RENDER_GIT_BRANCH: 'main' });
    expect(r.appEnv).toBe('live');
    expect(r.baseUrl).toBe(LIVE_BACKEND_URL);
  });

  it('uses TEST for staging and feature branches', () => {
    expect(resolveBackendEnv({ RENDER_GIT_BRANCH: 'staging' }).baseUrl).toBe(
      TEST_BACKEND_URL,
    );
    expect(resolveBackendEnv({ RENDER_GIT_BRANCH: 'feat/x' }).appEnv).toBe(
      'test',
    );
  });

  it('defaults to TEST when nothing is set', () => {
    const r = resolveBackendEnv({});
    expect(r.appEnv).toBe('test');
    expect(r.source).toBe('default');
  });

  it('lets APP_ENV override the branch', () => {
    expect(
      resolveBackendEnv({ APP_ENV: 'production', RENDER_GIT_BRANCH: 'staging' })
        .baseUrl,
    ).toBe(LIVE_BACKEND_URL);
    expect(
      resolveBackendEnv({ APP_ENV: 'test', RENDER_GIT_BRANCH: 'main' }).baseUrl,
    ).toBe(TEST_BACKEND_URL);
  });

  it('lets explicit URLs win and normalises the trailing slash', () => {
    const r = resolveBackendEnv({
      PHP_API_BASE_URL: 'https://example.test/api',
      BACKEND_URL: 'https://other.test/',
      RENDER_GIT_BRANCH: 'main',
    });
    expect(r.baseUrl).toBe('https://example.test/api/');
    expect(r.source).toBe('PHP_API_BASE_URL');
    expect(
      resolveBackendEnv({ BACKEND_URL: 'https://loadgo.in/loadgo' }),
    ).toMatchObject({ baseUrl: LIVE_BACKEND_URL, appEnv: 'live' });
  });

  it('labels the test URL as test when given explicitly', () => {
    expect(
      resolveBackendEnv({ BACKEND_URL: 'https://loadgo.in/loadgotest/' }),
    ).toMatchObject({ appEnv: 'test', baseUrl: TEST_BACKEND_URL });
  });
});
