import { createHmac, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import {
  PAIR_PROOF_LABEL,
  decodeCanonicalBase64url,
} from '@canopy/protocol/remote-control/security';

export function remoteControlHostName(): string {
  const name = hostname()
    .replace(/\.local$/i, '')
    .trim();
  return (name.length > 0 ? name : 'Computer').slice(0, 120);
}

export function pairingProofFor(
  secret: Uint8Array,
  transcriptHash: Uint8Array,
): Buffer {
  return createHmac('sha256', secret)
    .update(PAIR_PROOF_LABEL, 'utf8')
    .update(transcriptHash)
    .digest();
}

export function pairingProofMatches(
  proof: string,
  secret: Uint8Array,
  transcriptHash: Uint8Array,
): boolean {
  const received = decodeCanonicalBase64url(proof, 32);
  if (received === null) return false;
  const expected = pairingProofFor(secret, transcriptHash);
  return (
    received.byteLength === expected.byteLength &&
    timingSafeEqual(received, expected)
  );
}
