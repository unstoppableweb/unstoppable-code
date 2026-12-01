import 'server-only';
import { createHmac } from 'node:crypto';
import {
  DEVICE_RELAY_TOKEN_TTL_MS,
  DeviceRelayTokenClaimsSchema,
  type DeviceRelayTokenClaims,
  type DeviceKind,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import type { DeviceRelayConfig } from './config';

/**
 * Sign relay token claims as
 * `base64url(JSON(claims)) + '.' + base64url(HMAC-SHA256(secret, firstPart))`,
 * both parts base64url without padding. The relay verifies the HMAC over the
 * first part exactly as received, so it never re-serializes the claims.
 *
 * Claims are validated before signing; invalid claims throw.
 */
export function signDeviceRelayToken(
  claims: DeviceRelayTokenClaims,
  secret: string,
): string {
  const validated = DeviceRelayTokenClaimsSchema.parse(claims);
  const encodedClaims = Buffer.from(
    JSON.stringify({
      v: validated.v,
      userId: validated.userId,
      deviceId: validated.deviceId,
      expiresAt: validated.expiresAt,
      ...(validated.kind === undefined ? {} : { kind: validated.kind }),
    }),
    'utf8',
  ).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(encodedClaims)
    .digest('base64url');
  return `${encodedClaims}.${signature}`;
}

export interface MintDeviceRelayTokenInput {
  userId: string;
  deviceId: string;
  kind?: DeviceKind;
  config: DeviceRelayConfig;
  /** Milliseconds since the epoch; defaults to the current time. */
  now?: number;
}

/** Mint a short-lived relay token for one device of one account. */
export function mintDeviceRelayToken(
  input: MintDeviceRelayTokenInput,
): DeviceRelayTokenResponse {
  const expiresAt = (input.now ?? Date.now()) + DEVICE_RELAY_TOKEN_TTL_MS;
  const token = signDeviceRelayToken(
    {
      v: 1,
      userId: input.userId,
      deviceId: input.deviceId,
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      expiresAt,
    },
    input.config.secret,
  );
  return {
    token,
    relayUrl: input.config.relayUrl,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}
