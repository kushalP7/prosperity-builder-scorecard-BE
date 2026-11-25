/**
 * Defensive parsing for query params on PUBLIC endpoints.
 *
 * Express hands us `string | string[] | ParsedQs` for every query value, so
 * `?search=a&search=b` would otherwise reach `.trim()` as an array and 500.
 * These helpers always return a safe, bounded value (or undefined).
 */

const DEFAULT_MAX_TEXT = 100;
const MAX_PAGE = 100_000;

/** Max rows any public list endpoint may return per page. */
export const MAX_PUBLIC_PAGE_SIZE = 100;

/** Hard ceiling for list endpoints called WITHOUT page/limit (admin tables are small). */
export const MAX_UNPAGINATED_ROWS = 500;

/** First value as a trimmed, length-capped string; undefined if absent/empty/not a string. */
export function cleanText(raw: unknown, maxLength = DEFAULT_MAX_TEXT): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, maxLength);
  return trimmed === '' ? undefined : trimmed;
}

/** 4-digit year (e.g. "2026") or undefined. Anything else would build an invalid Date. */
export function cleanYear(raw: unknown): string | undefined {
  const value = cleanText(raw, 10);
  return value && /^\d{4}$/.test(value) ? value : value === 'all' ? 'all' : undefined;
}

/** Positive integer clamped to [1, max]; undefined if absent or not numeric. */
export function cleanPositiveInt(raw: unknown, max: number): number | undefined {
  const value = cleanText(raw, 12);
  if (value === undefined) return undefined;
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(Math.max(1, n), max);
}

export const cleanPage = (raw: unknown) => cleanPositiveInt(raw, MAX_PAGE);
export const cleanLimit = (raw: unknown) => cleanPositiveInt(raw, MAX_PUBLIC_PAGE_SIZE);
