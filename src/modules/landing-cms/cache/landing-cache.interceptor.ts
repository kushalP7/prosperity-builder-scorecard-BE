import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable, lastValueFrom, of } from 'rxjs';
import { tap } from 'rxjs/operators';
import { LandingCacheService } from './landing-cache.service';

/** Query params that can change a landing list response. Anything else is ignored in the key. */
const KEYED_PARAMS = [
  'status', 'featured', 'search', 'page', 'limit', 'sortBy',
  'year', 'type', 'mediaType', 'category',
] as const;

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Class-level interceptor for the landing-cms controllers:
 *  - GET  -> served from LandingCacheService (one DB query per key per TTL)
 *  - other methods -> on success, drop the whole cache so CMS edits are visible at once
 */
@Injectable()
export class LandingCacheInterceptor implements NestInterceptor {
  constructor(private readonly cache: LandingCacheService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    // Only real writes invalidate. HEAD/OPTIONS must never clear the cache (cheap bypass otherwise).
    if (WRITE_METHODS.has(req.method)) {
      return next.handle().pipe(tap(() => this.cache.invalidate()));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return next.handle();
    }

    const value = await this.cache.wrap(this.keyFor(req), () => lastValueFrom(next.handle()));

    // Browsers always revalidate (so admins see edits); a shared cache in front (nginx/CDN),
    // if you add one, may reuse the response briefly.
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30');
    return of(value);
  }

  private keyFor(req: Request): string {
    // /api/v1/landing-cms/x and /landing-cms/x are the same resource.
    const path = req.path.replace(/^\/api\/v1/, '');
    const query = req.query as Record<string, unknown>;
    const parts: string[] = [];
    for (const name of KEYED_PARAMS) {
      const raw = query[name];
      const value = Array.isArray(raw) ? raw[0] : raw;
      if (typeof value === 'string' && value !== '') {
        parts.push(`${name}=${value.slice(0, 100)}`);
      }
    }
    return `${path}?${parts.join('&')}`;
  }
}
