import {
  MIN_LIVE_ARTIFACT_ACCESS_SECRET_BYTES,
  MIN_LIVE_ARTIFACT_TOKEN_SECRET_BYTES,
} from '@canopy/protocol/live-artifacts';
import { readBooleanSetting, readSetting } from '@/lib/config/env';
import { liveArtifactShareDomain } from './live-share-domain';

export { liveArtifactShareDomain };

export function isLiveArtifactsKillSwitchOn(): boolean {
  return readBooleanSetting('CANOPY_LIVE_ARTIFACTS_DISABLED');
}

function secretBytes(
  value: string | undefined,
  minBytes: number,
): Uint8Array | null {
  if (value === undefined) return null;
  const bytes = new TextEncoder().encode(value);
  return bytes.byteLength >= minBytes ? bytes : null;
}

export function liveArtifactTokenSecret(): Uint8Array | null {
  return secretBytes(
    readSetting('ARTIFACT_GATEWAY_TOKEN_SECRET'),
    MIN_LIVE_ARTIFACT_TOKEN_SECRET_BYTES,
  );
}

export function liveArtifactAccessSecret(): Uint8Array | null {
  return secretBytes(
    readSetting('ARTIFACT_GATEWAY_ACCESS_SECRET'),
    MIN_LIVE_ARTIFACT_ACCESS_SECRET_BYTES,
  );
}

export function liveArtifactGatewayInternalOrigin(): string | null {
  const value = readSetting('CANOPY_ARTIFACT_GATEWAY_INTERNAL_URL');
  if (value === undefined) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

export interface LiveArtifactServingConfig {
  readonly shareDomain: string;
  readonly tokenSecret: Uint8Array;
}

export function liveArtifactServingConfig(): LiveArtifactServingConfig | null {
  if (isLiveArtifactsKillSwitchOn()) return null;
  const shareDomain = liveArtifactShareDomain();
  const tokenSecret = liveArtifactTokenSecret();
  return shareDomain === null || tokenSecret === null
    ? null
    : { shareDomain, tokenSecret };
}
