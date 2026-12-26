// ─── Server Configuration ─────────────────────────────────────────────────────

import { resolveBackendEnv } from './environment';

/** Resolved once at startup from the git branch (see environment.ts). */
export const RESOLVED_ENV = resolveBackendEnv();
export const BACKEND_BASE_URL = RESOLVED_ENV.baseUrl;

/** Optional service JWT for server-to-server PHP API calls */
export const BACKEND_SERVICE_TOKEN = process.env.BACKEND_SERVICE_TOKEN || '';

/** R12: PHP call timeouts. Reads fail fast; writes allow for PHP's own synchronous notify to Nest. */
export const BACKEND_READ_TIMEOUT_MS =
  Number(process.env.BACKEND_READ_TIMEOUT_MS) || 8 * 1000;
export const BACKEND_WRITE_TIMEOUT_MS =
  Number(process.env.BACKEND_WRITE_TIMEOUT_MS) || 15 * 1000;

// Timer durations (in milliseconds)
export const SCREEN_TIMER_MS = 60 * 1000; // 60 seconds — time shown on driver screen per trip
export const BACKGROUND_TIMER_MS = 5 * 60 * 1000; // 5 minutes — total lifetime of a trip in a driver's queue
export const ROTATION_GAP_MS = 5 * 1000; // 5 seconds — gap between trip rotations
export const LOCATION_UPDATE_THROTTLE_MS = 1000; // 1 second — max location broadcasts per driver
/** R20: how often a driver's live location is written to PHP (patchDriver). */
export const LOCATION_PERSIST_INTERVAL_MS =
  Number(process.env.LOCATION_PERSIST_INTERVAL_MS) || 5 * 1000;
export const DISCONNECT_GRACE_MS = 30 * 1000; // 30 seconds — grace before driver queue cleanup
/** @deprecated Prefer gradual rejection cooldown helpers below */
export const REJECTION_COOLDOWN_MS = 30 * 1000;
/** First rejection of a trip hides it for this long */
export const REJECTION_COOLDOWN_INITIAL_MS = 30 * 1000;
/**
 * After the 2nd rejection, each further rejection adds this step.
 * Progression: 30s → 60s → 110s → 160s → 210s …
 */
export const REJECTION_COOLDOWN_SECOND_MS = 60 * 1000;
export const REJECTION_COOLDOWN_STEP_MS = 50 * 1000;
// Re-offer after a cooldown: PHP status lookups per attempt, and how often to
// look again while the driver cannot take offers (e.g. mid-reconnect).
export const REOFFER_STATUS_LOOKUPS = 3;
export const REOFFER_LOOKUP_RETRY_MS = 2 * 1000;
export const REOFFER_RETRY_MS = 10 * 1000;
export const REOFFER_MAX_ATTEMPTS = 6;

/** Gradual per-driver-per-trip rejection cooldown in milliseconds */
export function rejectionCooldownMsForCount(rejectionCount: number): number {
  const count = Math.max(1, Math.floor(rejectionCount));
  if (count === 1) {
    return REJECTION_COOLDOWN_INITIAL_MS;
  }
  if (count === 2) {
    return REJECTION_COOLDOWN_SECOND_MS;
  }
  return (
    REJECTION_COOLDOWN_SECOND_MS + (count - 2) * REJECTION_COOLDOWN_STEP_MS
  );
}
export const TRIP_LOOKUP_CACHE_TTL_MS = 8 * 1000; // collapse burst getLiveTripData calls
export const PENDING_TERMINAL_COOLDOWN_MS = 30 * 1000; // block stale restore after failed complete
export const DRIVER_RECONNECT_WINDOW_MS = 5 * 60 * 1000; // emit DRIVER_RECONNECTED window

// F3: 15 s + 30 s meant up to ~45 s before a dead driver socket was noticed.
// 10 s + 15 s keeps it under ~25 s; the 30 s reconnect grace is unchanged.
export const SOCKET_PING_INTERVAL_MS =
  Number(process.env.SOCKET_PING_INTERVAL_MS) || 10 * 1000;
export const SOCKET_PING_TIMEOUT_MS =
  Number(process.env.SOCKET_PING_TIMEOUT_MS) || 15 * 1000;

/** Trip API status codes considered "active" for socket room rejoin */
export const ACTIVE_TRIP_STATUSES = [2, 4] as const;

/** Trip lifecycle status codes sent to patchLiveTripData.php */
export const TRIP_STATUS = {
  REQUESTED: 1,
  ACCEPTED: 2,
  STARTED: 4,
  COMPLETED: 5,
  CANCELLED_BY_USER: 6,
  CANCELLED_BY_DRIVER: 7,
  REQUEST_TIMEOUT: 8,
} as const;

export const BACKEND_ENDPOINTS = {
  PATCH_LIVE_TRIP:
    process.env.BACKEND_PATCH_LIVE_TRIP_PATH || 'patchLiveTripData.php',
  PATCH_DRIVER: process.env.BACKEND_PATCH_DRIVER_PATH || 'patchDriver.php',
  GET_LIVE_TRIP:
    process.env.BACKEND_GET_LIVE_TRIP_PATH || 'getLiveTripData.php',
  SEND_TRIP_OFFER_PUSH:
    process.env.BACKEND_SEND_TRIP_OFFER_PUSH_PATH || 'sendTripOfferPush.php',
};

/** Offer push to an online driver with no socket: once per driver+trip within this window. */
export const OFFER_PUSH_DEDUPE_MS = 5 * 60 * 1000;
