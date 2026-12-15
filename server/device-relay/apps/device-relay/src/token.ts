import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import {
  DeviceRelayTokenClaimsSchema,
  type DeviceRelayTokenClaims,
} from '@canopy/protocol/device-relay';

/**
 * Relay token codec. A token is
 * `base64url(JSON(claims)) + '.' + base64url(HMAC-SHA256(secret, firstPart))`.
 * The web app mints tokens with the same secret; `signDeviceRelayToken` is the
 * reference encoder both sides must agree with.
 */

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
const HMAC_BYTES = 32;
const ED25519_PUBLIC_KEY_BYTES = 32;
const DEVICE_ID_BYTES = 16;

export type DeviceRelayTokenFailure =
  | 'malformed'
  | 'bad_signature'
  | 'invalid_claims'
  | 'expired';

export type DeviceRelayTokenVerification =
  | { ok: true; claims: DeviceRelayTokenClaims }
  | { ok: false; reason: DeviceRelayTokenFailure };

function sign(payloadSegment: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(payloadSegment).digest();
}

export function signDeviceRelayToken(
  claims: DeviceRelayTokenClaims,
  secret: string,
): string {
  claims = DeviceRelayTokenClaimsSchema.parse(claims);
  // Fixed key order, matching the web app's minting side.
  const canonicalClaims: DeviceRelayTokenClaims =
    claims.v === 2
      ? {
          v: claims.v,
          userId: claims.userId,
          deviceId: claims.deviceId,
          expiresAt: claims.expiresAt,
          kind: claims.kind,
          liveShare: {
            grantId: claims.liveShare.grantId,
            hostUserId: claims.liveShare.hostUserId,
            hostDeviceId: claims.liveShare.hostDeviceId,
          },
        }
      : {
          v: claims.v,
          userId: claims.userId,
          deviceId: claims.deviceId,
          expiresAt: claims.expiresAt,
          ...(claims.kind === undefined ? {} : { kind: claims.kind }),
        };
  const payloadSegment = Buffer.from(
    JSON.stringify(canonicalClaims),
    'utf8',
  ).toString('base64url');
  return `${payloadSegment}.${sign(payloadSegment, secret).toString('base64url')}`;
}

function parseClaims(payloadSegment: string): unknown {
  try {
    return JSON.parse(
      Buffer.from(payloadSegment, 'base64url').toString('utf8'),
    );
  } catch {
    return undefined;
  }
}

export function verifyDeviceRelayToken(
  token: string,
  secret: string,
  now: number,
): DeviceRelayTokenVerification {
  const segments = token.split('.');
  const payloadSegment = segments[0];
  const signatureSegment = segments[1];
  if (
    segments.length !== 2 ||
    payloadSegment === undefined ||
    signatureSegment === undefined ||
    !BASE64URL_SEGMENT.test(payloadSegment) ||
    !BASE64URL_SEGMENT.test(signatureSegment)
  ) {
    return { ok: false, reason: 'malformed' };
  }

  const expected = sign(payloadSegment, secret);
  const presented = Buffer.from(signatureSegment, 'base64url');
  if (
    presented.byteLength !== HMAC_BYTES ||
    !timingSafeEqual(presented, expected)
  ) {
    return { ok: false, reason: 'bad_signature' };
  }

  const claims = DeviceRelayTokenClaimsSchema.safeParse(
    parseClaims(payloadSegment),
  );
  if (!claims.success) return { ok: false, reason: 'invalid_claims' };
  if (claims.data.expiresAt <= now) return { ok: false, reason: 'expired' };
  return { ok: true, claims: claims.data };
}

/**
 * The device ID bound to a raw Ed25519 public key: base64url of the first 16
 * bytes of SHA-256 over the 32 key bytes. Returns `null` for anything that is
 * not a base64url-encoded 32-byte key.
 */
export function deviceIdForPublicKey(publicKey: string): string | null {
  if (!BASE64URL_SEGMENT.test(publicKey)) return null;
  const keyBytes = Buffer.from(publicKey, 'base64url');
  if (keyBytes.byteLength !== ED25519_PUBLIC_KEY_BYTES) return null;
  return createHash('sha256')
    .update(keyBytes)
    .digest()
    .subarray(0, DEVICE_ID_BYTES)
    .toString('base64url');
}
