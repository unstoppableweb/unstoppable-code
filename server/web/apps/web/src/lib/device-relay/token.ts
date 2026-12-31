import 'server-only';
import { createHmac } from 'node:crypto';
import {
  DEVICE_RELAY_TOKEN_TTL_MS,
  DeviceRelayTokenClaimsSchema,
  type DeviceRelayLiveShareGrant,
  type DeviceRelayTokenClaims,
  type DeviceKind,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import type { DeviceRelayConfig } from './config';

export function signDeviceRelayToken(
  claims: DeviceRelayTokenClaims,
  secret: string,
): string {
  const validated = DeviceRelayTokenClaimsSchema.parse(claims);
  const canonical =
    validated.v === 2
      ? {
          v: validated.v,
          userId: validated.userId,
          deviceId: validated.deviceId,
          expiresAt: validated.expiresAt,
          kind: validated.kind,
          liveShare: {
            grantId: validated.liveShare.grantId,
            hostUserId: validated.liveShare.hostUserId,
            hostDeviceId: validated.liveShare.hostDeviceId,
          },
        }
      : {
          v: validated.v,
          userId: validated.userId,
          deviceId: validated.deviceId,
          expiresAt: validated.expiresAt,
          ...(validated.kind === undefined ? {} : { kind: validated.kind }),
        };
  const encodedClaims = Buffer.from(JSON.stringify(canonical), 'utf8').toString(
    'base64url',
  );
  const signature = createHmac('sha256', secret)
    .update(encodedClaims)
    .digest('base64url');
  return `${encodedClaims}.${signature}`;
}

export interface MintDeviceRelayTokenInput {
  userId: string;
  deviceId: string;
  kind?: DeviceKind;
  liveShare?: DeviceRelayLiveShareGrant;
  config: DeviceRelayConfig;
  now?: number;
}

export function mintDeviceRelayToken(
  input: MintDeviceRelayTokenInput,
): DeviceRelayTokenResponse {
  const expiresAt = (input.now ?? Date.now()) + DEVICE_RELAY_TOKEN_TTL_MS;
  const token = signDeviceRelayToken(
    input.liveShare === undefined
      ? {
          v: 1,
          userId: input.userId,
          deviceId: input.deviceId,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          expiresAt,
        }
      : {
          v: 2,
          userId: input.userId,
          deviceId: input.deviceId,
          expiresAt,
          kind: 'desktop',
          liveShare: input.liveShare,
        },
    input.config.secret,
  );
  return {
    token,
    relayUrl: input.config.relayUrl,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}
