/**
 * The chat transient-retry policy a scheduler host reads (CAN-7735), shared
 * by Electron main and core-daemon (CAN-9908): the retry cadence and the
 * resume prompt a retry sends. `@canopy/execution-engine/agent-failures`
 * re-exports the cadence, so both hosts keep one source.
 *
 * Cadence semantics: the delay before attempt `A` (1-based) is index
 * `A - 1`: `[30s, 30s, 60s, 60s, 120s]`, 5 attempts, then give up. These
 * values are internal (not user-facing copy).
 */
export const CHAT_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [
  30_000, 30_000, 60_000, 60_000, 120_000,
];

/** Number of chat retry attempts before giving up (= 5). */
export const CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS =
  CHAT_TRANSIENT_RETRY_DELAYS_MS.length;

export {
  computeUsageLimitResumePrompt,
  isLatestUserMessageHidden,
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
  type UsageLimitResumePrompt,
} from '@canopy/agent-transcript';
