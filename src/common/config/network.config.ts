/**
 * Resolves Express' `trust proxy` setting from TRUST_PROXY.
 *
 * Behind nginx / a load balancer, `req.ip` is the PROXY's address unless Express
 * is told to read X-Forwarded-For. Rate limiting keys on `req.ip`, so without this
 * every visitor shares one bucket and a single abusive client locks everyone out.
 *
 *   unset            -> 1 (one proxy hop, e.g. nginx) in production, false otherwise
 *   "false" / "0"    -> false (Node is directly exposed; never trust the header)
 *   "true"           -> true  (trust all hops; spoofable, avoid)
 *   "1", "2", ...    -> number of trusted proxy hops (nginx = 1, Cloudflare + nginx = 2)
 *   anything else    -> passed through ("loopback", CIDR list, ...)
 */
export function resolveTrustProxy(
  raw: string | undefined = process.env.TRUST_PROXY,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean | number | string {
  const value = (raw ?? '').trim();
  if (value === '') return nodeEnv === 'production' ? 1 : false;
  const lower = value.toLowerCase();
  if (lower === 'false') return false;
  if (lower === 'true') return true;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    return hops === 0 ? false : hops;
  }
  return value;
}

/**
 * Allowed browser origins from CORS_ORIGINS (comma separated) plus FRONTEND_URL.
 * Returns null when CORS_ORIGINS is not set -> caller keeps the permissive default.
 */
export function resolveCorsOrigins(
  raw: string | undefined = process.env.CORS_ORIGINS,
  frontendUrl: string | undefined = process.env.FRONTEND_URL,
): string[] | null {
  const list = (raw ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (list.length === 0) return null;
  const front = (frontendUrl ?? '').trim().replace(/\/+$/, '');
  if (front && !list.includes(front)) list.push(front);
  return list;
}
