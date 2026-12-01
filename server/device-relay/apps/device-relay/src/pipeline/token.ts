import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  canonicalPipelineRelayClaims,
  PipelineRelayTokenClaimsSchema,
  type PipelineRelayTokenClaims,
} from '@canopy/protocol/pipeline-relay';

/**
 * Pipeline relay token codec (CAN-6170). A token is
 * `base64url(JSON(claims)) + '.' + base64url(HMAC-SHA256(secret, firstPart))`,
 * the device relay's format with its own claims and its own secret. The web
 * core signs with the same secret; `signPipelineRelayToken` is the reference
 * encoder both sides must agree with.
 */

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
const HMAC_BYTES = 32;

export type PipelineRelayTokenFailure =
  | 'malformed'
  | 'bad_signature'
  | 'invalid_claims'
  | 'expired';

export type PipelineRelayTokenVerification =
  | { ok: true; claims: PipelineRelayTokenClaims }
  | { ok: false; reason: PipelineRelayTokenFailure };

function sign(payloadSegment: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(payloadSegment).digest();
}

export function signPipelineRelayToken(
  claims: PipelineRelayTokenClaims,
  secret: string,
): string {
  const payloadSegment = Buffer.from(
    JSON.stringify(canonicalPipelineRelayClaims(claims)),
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

export function verifyPipelineRelayToken(
  token: string,
  secret: string,
  now: number,
): PipelineRelayTokenVerification {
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
  const claims = PipelineRelayTokenClaimsSchema.safeParse(
    parseClaims(payloadSegment),
  );
  if (!claims.success) return { ok: false, reason: 'invalid_claims' };
  if (claims.data.expiresAt <= now) return { ok: false, reason: 'expired' };
  return { ok: true, claims: claims.data };
}
