import { Injectable } from '@nestjs/common';

interface Entry {
  expiresAt: number;
  value: unknown;
}

/**
 * Tiny in-process cache for PUBLIC landing-page reads.
 *
 * - Identical concurrent requests share ONE database query (no stampede).
 * - Entries live for LANDING_CACHE_TTL_MS (default 60s) and are all dropped the
 *   moment any CMS write succeeds (see LandingCacheInterceptor), so admin edits
 *   show up immediately.
 * - Bounded: at most MAX_ENTRIES keys, oldest evicted first, so attackers cannot
 *   grow memory by varying query strings.
 *
 * Single-process by design (PM2 runs one instance). If you ever run several
 * instances, each keeps its own copy and invalidation is per-instance.
 */
@Injectable()
export class LandingCacheService {
  private static readonly MAX_ENTRIES = 300;

  private readonly store = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  /** Bumped on invalidate so a slow, pre-invalidation load can't re-store stale data. */
  private generation = 0;

  private ttlMs(): number {
    const n = Number(process.env.LANDING_CACHE_TTL_MS);
    return Number.isFinite(n) && n >= 0 ? n : 60_000;
  }

  async wrap<T>(key: string, load: () => Promise<T>): Promise<T> {
    const ttl = this.ttlMs();
    if (ttl === 0) return load();

    const hit = this.store.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.value as T;
    if (hit) this.store.delete(key);

    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;

    const startedAt = this.generation;
    const promise = (async () => {
      const result = await load();
      // Detach from ORM instances and freeze what clients will actually see.
      const plain = JSON.parse(JSON.stringify(result)) as T;
      if (startedAt === this.generation) this.set(key, plain, ttl);
      return plain;
    })().finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key);
    });

    this.inflight.set(key, promise);
    return promise;
  }

  invalidate(): void {
    this.generation += 1;
    this.store.clear();
    this.inflight.clear();
  }

  private set(key: string, value: unknown, ttl: number): void {
    if (this.store.size >= LandingCacheService.MAX_ENTRIES) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { value, expiresAt: Date.now() + ttl });
  }
}
