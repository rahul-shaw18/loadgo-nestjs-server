// ─── Branch-driven environment resolution ─────────────────────────────────────
// main => LIVE PHP API; every other branch (staging, feature branches) => TEST.

export const LIVE_BACKEND_URL = 'https://loadgo.in/loadgo/';
export const TEST_BACKEND_URL = 'https://loadgo.in/loadgotest/';

export type AppEnv = 'live' | 'test';

export interface ResolvedBackendEnv {
  appEnv: AppEnv;
  baseUrl: string;
  /** Which input decided the result (for the startup log). */
  source: string;
  branch: string;
}

const LIVE_ALIASES = ['live', 'production', 'prod', 'main'];

function withTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

function labelForUrl(url: string): AppEnv {
  return withTrailingSlash(url) === LIVE_BACKEND_URL ? 'live' : 'test';
}

/**
 * Precedence:
 *  1. PHP_API_BASE_URL  explicit URL override
 *  2. BACKEND_URL       legacy explicit URL override
 *  3. APP_ENV           live|production|prod|main => live, anything else => test
 *  4. RENDER_GIT_BRANCH (set by Render) main => live, anything else => test
 *  5. default           test (safe)
 */
export function resolveBackendEnv(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedBackendEnv {
  const branch = (env.RENDER_GIT_BRANCH ?? '').trim();
  const isLive = (value: string) => LIVE_ALIASES.includes(value.toLowerCase());

  const explicit = (env.PHP_API_BASE_URL ?? '').trim();
  if (explicit) {
    return {
      appEnv: labelForUrl(explicit),
      baseUrl: withTrailingSlash(explicit),
      source: 'PHP_API_BASE_URL',
      branch,
    };
  }

  const legacy = (env.BACKEND_URL ?? '').trim();
  if (legacy) {
    return {
      appEnv: legacy.startsWith(LIVE_BACKEND_URL.slice(0, -1))
        ? 'live'
        : 'test',
      baseUrl: withTrailingSlash(legacy),
      source: 'BACKEND_URL',
      branch,
    };
  }

  const appEnvVar = (env.APP_ENV ?? '').trim();
  if (appEnvVar) {
    const appEnv: AppEnv = isLive(appEnvVar) ? 'live' : 'test';
    return {
      appEnv,
      baseUrl: appEnv === 'live' ? LIVE_BACKEND_URL : TEST_BACKEND_URL,
      source: 'APP_ENV',
      branch,
    };
  }

  if (branch) {
    const appEnv: AppEnv = branch === 'main' ? 'live' : 'test';
    return {
      appEnv,
      baseUrl: appEnv === 'live' ? LIVE_BACKEND_URL : TEST_BACKEND_URL,
      source: 'RENDER_GIT_BRANCH',
      branch,
    };
  }

  return {
    appEnv: 'test',
    baseUrl: TEST_BACKEND_URL,
    source: 'default',
    branch,
  };
}
