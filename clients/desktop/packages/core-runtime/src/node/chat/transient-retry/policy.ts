export const CHAT_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [
  30_000, 30_000, 60_000, 60_000, 120_000,
];

export const CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS =
  CHAT_TRANSIENT_RETRY_DELAYS_MS.length;

export {
  computeUsageLimitResumePrompt,
  isLatestUserMessageHidden,
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
  type UsageLimitResumePrompt,
} from '@canopy/agent-transcript';
