import { isIP } from 'node:net';
import { checkBackendApiGatewayIngress } from './backend-api/gateway-ingress';
import { isFastlyIp } from './fastly-ip-ranges';
import { loggerFor } from './logger';

const logger = loggerFor('client-ip');

let gatewayConfigErrorLogged = false;

/** Resolved client IP the proxy forwards; inbound values are discarded. */
export const CLIENT_IP_HEADER = 'x-canopy-client-ip';

/** Self-host default: no trusted hops, so the rightmost entry is the client. */
const DEFAULT_TRUSTED_PROXY_HOPS = 0;

/**
 * `CANOPY_TRUSTED_PROXY_HOPS`: how many `X-Forwarded-For` entries the
 * deployment's own infrastructure appends after the client's address. Read on
 * every call; anything but a non-negative integer means the default.
 */
function trustedProxyHops(): number {
  const raw = process.env.CANOPY_TRUSTED_PROXY_HOPS?.trim();
  if (!raw) return DEFAULT_TRUSTED_PROXY_HOPS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_TRUSTED_PROXY_HOPS;
}

/** Validate a bare literal, expand IPv6, and unwrap both mapped IPv4 spellings. */
export function normalizeIpLiteral(ip: string): string | null {
  if (ip.includes('%')) return null;
  const family = isIP(ip);
  if (family === 0) return null;
  if (family === 4) return ip;
  let hex = ip.toLowerCase();
  if (hex.includes('.')) {
    const lastColon = hex.lastIndexOf(':');
    const octets = hex
      .slice(lastColon + 1)
      .split('.')
      .map(Number);
    const high = (octets[0] * 256 + octets[1]).toString(16);
    const low = (octets[2] * 256 + octets[3]).toString(16);
    hex = hex.slice(0, lastColon + 1) + high + ':' + low;
  }
  const halves = hex.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const words =
    halves.length === 2
      ? [
          ...left,
          ...Array<string>(8 - left.length - right.length).fill('0'),
          ...right,
        ]
      : left;
  const numbers = words.map((word) => Number.parseInt(word, 16));
  if (
    numbers.slice(0, 5).every((word) => word === 0) &&
    numbers[5] === 0xffff
  ) {
    return [
      numbers[6] >>> 8,
      numbers[6] & 255,
      numbers[7] >>> 8,
      numbers[7] & 255,
    ].join('.');
  }
  return numbers.map((word) => word.toString(16).padStart(4, '0')).join(':');
}

/**
 * {@link checkBackendApiGatewayIngress} for client-IP callers. A bad
 * `BACKEND_API_GATEWAY_HOSTS` must not fail every route or limiter, so a throw
 * is treated as brand ingress and logged once (auth.ts still fails startup on
 * it). The proxy and every limiter share this check so they fall back alike.
 */
export function safeIsBackendApiGatewayIngress(headers: Headers): boolean {
  return checkBackendApiGatewayIngress(headers, (error) => {
    if (gatewayConfigErrorLogged) return;
    gatewayConfigErrorLogged = true;
    logger.error('API gateway host check failed; using brand-path client IP', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Brand hosts: trust only the ingress-appended suffix. API gateway requests
 * use {@link resolveGatewayPathClientIp}.
 */
export function resolveTrustedClientIp(
  request: Pick<Request, 'headers'>,
): string | null {
  return safeIsBackendApiGatewayIngress(request.headers)
    ? resolveGatewayPathClientIp(request)
    : resolveBrandPathClientIp(request);
}

/**
 * Gateway-path resolution for a request already matched as gateway ingress
 * (Fastly, the API load balancer, then Kong, which reaches canopy-web
 * in-cluster directly; the GKE Gateway does not route the load balancer host).
 * The client comes from `Fastly-Client-IP`, which UD's Fastly service pins to
 * the edge client. That trust assumes the request came through UD's Fastly
 * service: the load balancer admits any Fastly customer's traffic and there is
 * no origin-auth header, so a value forged through another Fastly service is a
 * known, accepted residual risk. Without a valid pinned value, Kong's appended
 * hop is skipped too. `X-Real-IP` is never read: on the gateway path it is a
 * Google front end address.
 */
export function resolveGatewayPathClientIp(
  request: Pick<Request, 'headers'>,
): string | null {
  const pinned = request.headers.get('fastly-client-ip')?.trim();
  const address = pinned ? normalizeIpLiteral(pinned) : null;
  // Kong appends one more hop than the brand path, so the fallback walks
  // `hops + 1` (3 when deployed with 2).
  return (
    address ?? resolveForwardedChain(request.headers, trustedProxyHops() + 1)
  );
}

/** Brand-path resolution only, ignoring any gateway configuration. */
export function resolveBrandPathClientIp(
  request: Pick<Request, 'headers'>,
): string | null {
  return resolveForwardedChain(request.headers, trustedProxyHops());
}

/**
 * The client address, counted from the RIGHT of the forwarding chain. Only
 * the right-most entries are appended by infrastructure; everything to their
 * left is whatever the caller sent, so counting from the left keys on a value
 * the caller chooses, which both defeats every per-IP limit and lets an
 * attacker grow the bucket maps without bound.
 *
 * The hop count is declared rather than guessed because a wrong guess fails in
 * opposite directions: too far left and the key is caller-supplied, so
 * rotating it bypasses the limit; too far right and the key is a shared edge
 * address, so one abuser rate-limits every visitor behind that edge. Neither
 * is recoverable from inside the request.
 *
 * - Hops 0 take the rightmost entry: a reverse proxy that sets the header.
 * - Hops 1 take the second from the right: a bare load balancer appending
 *   `<client>, <lb>`.
 * - Hops 2 and more (production: Fastly, then the load balancer) require a
 *   Fastly boundary and walk past shield hops. XFF alone cannot establish
 *   that a request arrived through the trusted ingress.
 *
 * A chain shorter than the declared depth, or with an invalid entry where
 * infrastructure should have appended, resolves to `null`: over-limiting an
 * unidentifiable caller is the safe direction, admitting a spoofed key is not.
 */
function resolveForwardedChain(headers: Headers, hops: number): string | null {
  const forwarded = headers.get('x-forwarded-for');
  if (!forwarded) return null;
  const chain = forwarded.split(',').map((entry) => entry.trim());
  if (hops < 2) {
    const chosen = chain.length - 1 - hops;
    if (chosen < 0) return null;
    for (let index = chain.length - 1; index > chosen; index -= 1) {
      if (normalizeIpLiteral(chain[index]) === null) return null;
    }
    return normalizeIpLiteral(chain[chosen]);
  }
  let index = chain.length - 1;
  for (let removed = 0; removed < hops - 1; removed += 1) {
    if (index < 0 || normalizeIpLiteral(chain[index]) === null) return null;
    index -= 1;
  }
  if (index < 0) return null;
  const boundary = normalizeIpLiteral(chain[index]);
  if (boundary === null || !isFastlyIp(boundary)) return null;
  for (index -= 1; index >= 0; index -= 1) {
    const address = normalizeIpLiteral(chain[index]);
    if (address === null) return null;
    if (!isFastlyIp(address)) return address;
  }
  return null;
}
