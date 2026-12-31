import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { type EgressAllowedOrigin, egressOriginFromUrl } from './egress-policy';
import { isSelfHostBuild } from './profile';

let gatewayOrigins: readonly EgressAllowedOrigin[] = [];

export function setModelGatewayEgressOrigins(
  baseUrls: readonly string[],
): void {
  if (!isSelfHostBuild()) return;
  const next: EgressAllowedOrigin[] = [];
  for (const value of baseUrls) {
    const normalized = normalizeModelGatewayBaseUrl(value);
    if (normalized === null) continue;
    const origin = egressOriginFromUrl(normalized);
    if (origin === null) continue;
    if (
      next.some(
        (existing) =>
          existing.host === origin.host && existing.port === origin.port,
      )
    )
      continue;
    next.push(origin);
  }
  gatewayOrigins = Object.freeze(next);
}

export function getModelGatewayEgressOrigins(): readonly EgressAllowedOrigin[] {
  return gatewayOrigins;
}
