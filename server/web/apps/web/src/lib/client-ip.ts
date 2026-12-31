import { isIP } from 'node:net';
import { checkBackendApiGatewayIngress } from './backend-api/gateway-ingress';
import { isFastlyIp } from './fastly-ip-ranges';
import { loggerFor } from './logger';

const logger = loggerFor('client-ip');

let gatewayConfigErrorLogged = false;

export const CLIENT_IP_HEADER = 'x-canopy-client-ip';

const DEFAULT_TRUSTED_PROXY_HOPS = 0;

function trustedProxyHops(): number {
  const raw = process.env.CANOPY_TRUSTED_PROXY_HOPS?.trim();
  if (!raw) return DEFAULT_TRUSTED_PROXY_HOPS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_TRUSTED_PROXY_HOPS;
}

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

export function safeIsBackendApiGatewayIngress(headers: Headers): boolean {
  return checkBackendApiGatewayIngress(headers, (error) => {
    if (gatewayConfigErrorLogged) return;
    gatewayConfigErrorLogged = true;
    logger.error('API gateway host check failed; using brand-path client IP', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export function resolveTrustedClientIp(
  request: Pick<Request, 'headers'>,
): string | null {
  return safeIsBackendApiGatewayIngress(request.headers)
    ? resolveGatewayPathClientIp(request)
    : resolveBrandPathClientIp(request);
}

export function resolveGatewayPathClientIp(
  request: Pick<Request, 'headers'>,
): string | null {
  const pinned = request.headers.get('fastly-client-ip')?.trim();
  const address = pinned ? normalizeIpLiteral(pinned) : null;
  return (
    address ?? resolveForwardedChain(request.headers, trustedProxyHops() + 1)
  );
}

export function resolveBrandPathClientIp(
  request: Pick<Request, 'headers'>,
): string | null {
  return resolveForwardedChain(request.headers, trustedProxyHops());
}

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
