import { createHmac } from 'node:crypto';
import type { VoiceIceServer } from '@canopy/protocol/remote-control';
import type { TurnSettings } from './config';

/** How long minted TURN credentials stay valid. */
export const TURN_CREDENTIAL_TTL_SECONDS = 10 * 60;

/**
 * TURN servers for one call. With a shared secret, credentials follow the
 * TURN REST API that coturn's `use-auth-secret` implements: the username is
 * `<expiry>:<label>` and the password is base64 HMAC-SHA1 of it under the
 * secret, so they lapse on their own. Static credentials are for a local
 * test server only. Without either, the TURN URLs are left out.
 */
export function turnServersFor(
  turn: TurnSettings | null,
  label: string,
  nowMs: number,
): VoiceIceServer[] {
  if (turn === null) return [];
  if (turn.secret !== undefined) {
    const expiry = Math.floor(nowMs / 1000) + TURN_CREDENTIAL_TTL_SECONDS;
    const username = `${String(expiry)}:${label}`;
    const credential = createHmac('sha1', turn.secret)
      .update(username)
      .digest('base64');
    return [{ urls: [...turn.urls], username, credential }];
  }
  if (turn.username !== undefined && turn.credential !== undefined)
    return [
      {
        urls: [...turn.urls],
        username: turn.username,
        credential: turn.credential,
      },
    ];
  return [];
}
