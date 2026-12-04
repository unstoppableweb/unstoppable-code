import { createSharedArtifactRateLimiter } from '@/lib/shared-artifacts/rate-limit';

/**
 * TURN credential issues per account (CAN-8781). coturn's `user-quota`
 * cannot cap an account, since every minted username is unique, so the web
 * core bounds how many it mints. A desktop asks once per call and reuses
 * credentials across calls while they last, so 30 an hour leaves room for
 * reconnects and several computers.
 *
 * Per pod, like the shared artifact limiters this reuses: with N pods an
 * account can mint up to N times this. That is enough for an abuse bound on
 * credentials that expire in an hour; a cross-pod counter would need a
 * table, as the memory search limiter's does.
 */
export const VOICE_TURN_ISSUES_PER_HOUR = 30;

export const voiceTurnIssueLimiter = createSharedArtifactRateLimiter({
  limit: VOICE_TURN_ISSUES_PER_HOUR,
  windowMs: 60 * 60 * 1000,
  maxKeys: 10_000,
});
