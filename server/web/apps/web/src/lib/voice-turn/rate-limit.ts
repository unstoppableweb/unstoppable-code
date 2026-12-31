import { createSharedArtifactRateLimiter } from '@/lib/shared-artifacts/rate-limit';

export const VOICE_TURN_ISSUES_PER_HOUR = 30;

export const voiceTurnIssueLimiter = createSharedArtifactRateLimiter({
  limit: VOICE_TURN_ISSUES_PER_HOUR,
  windowMs: 60 * 60 * 1000,
  maxKeys: 10_000,
});
