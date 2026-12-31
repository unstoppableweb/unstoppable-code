import { createHmac } from 'node:crypto';
import type { VoiceTurnCredentials } from '@canopy/protocol/canopy-core';

export const VOICE_TURN_CREDENTIAL_TTL_MS = 60 * 60 * 1000;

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
