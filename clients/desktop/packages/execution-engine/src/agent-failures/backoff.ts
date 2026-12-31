export {
  CHAT_TRANSIENT_RETRY_DELAYS_MS,
  CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS,
} from '@canopy/core-runtime/node/chat/transient-retry/policy';

export const PIPELINE_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [
  30_000, 30_000, 60_000, 60_000, 120_000, 120_000, 240_000, 240_000, 480_000,
  480_000,
];

export const PIPELINE_TRANSIENT_RETRY_MAX_ATTEMPTS =
  PIPELINE_TRANSIENT_RETRY_DELAYS_MS.length;
