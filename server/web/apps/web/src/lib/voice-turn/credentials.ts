import { createHmac } from 'node:crypto';
import type { VoiceTurnCredentials } from '@canopy/protocol/canopy-core';

/**
 * How long minted credentials last. A call runs at most 30 minutes and the
 * desktop reuses credentials while more than 35 minutes remain, so an hour
 * covers any call started on them.
 */
export const VOICE_TURN_CREDENTIAL_TTL_MS = 60 * 60 * 1000;

/**
 * TURN REST credentials for coturn's `use-auth-secret`: the username is
 * `<expiry unix seconds>:<user id>` and the credential is the base64
 * HMAC-SHA1 of the username under the shared secret, so they lapse on their
 * own. `userId` must be a stable, non-identifying account id without a colon.
 * Pure: the caller supplies the clock.
 */
export function mintVoiceTurnCredentials({
  host,
  secret,
  userId,
  now,
}: {
  readonly host: string;
  readonly secret: string;
  readonly userId: string;
  readonly now: number;
}): VoiceTurnCredentials {
  // The username is `<expiry>:<user id>`: an id with a colon would read as
  // another expiry, so it is refused rather than minted ambiguously.
  if (userId.length === 0 || userId.includes(':'))
    throw new Error('A TURN user id must be non-empty and contain no colon.');
  const expirySeconds = Math.floor((now + VOICE_TURN_CREDENTIAL_TTL_MS) / 1000);
  const username = `${expirySeconds}:${userId}`;
  const credential = createHmac('sha1', secret)
    .update(username)
    .digest('base64');
  return {
    iceServers: [
      { urls: [`stun:${host}:3478`] },
      {
        urls: [
          `turn:${host}:3478?transport=udp`,
          `turn:${host}:3478?transport=tcp`,
          `turns:${host}:443?transport=tcp`,
        ],
        username,
        credential,
      },
    ],
    expiresAt: expirySeconds * 1000,
  };
}
