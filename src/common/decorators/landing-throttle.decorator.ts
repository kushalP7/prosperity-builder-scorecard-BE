import { Throttle } from '@nestjs/throttler';

/**
 * Env is read per request (not at import time) because `.env` is loaded after
 * decorators are evaluated.
 */
function envNumber(name: string, fallback: number): () => number {
  return () => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
}

/**
 * Rate limit for PUBLIC landing-page GET endpoints.
 *
 * - Counted per client IP *per route* (ThrottlerGuard's default key includes the handler).
 * - Once exceeded, the IP is blocked on that route for `LANDING_RATE_BLOCK_MS`
 *   (the response carries a `Retry-After` header).
 *
 * Defaults: 60 requests / minute, 1 minute block.
 * Tune with LANDING_RATE_LIMIT and LANDING_RATE_BLOCK_MS (milliseconds).
 */
export const LandingPublicThrottle = () =>
  Throttle({
    default: {
      limit: envNumber('LANDING_RATE_LIMIT', 60),
      ttl: 60_000,
      blockDuration: envNumber('LANDING_RATE_BLOCK_MS', 60_000),
    },
  });
