export const SETTLE_MS = 60 * 1000;
export const FRESHNESS_MS = 2 * 60 * 60 * 1000;
export const WAKE_GRACE_MS = 60 * 60 * 1000;
export const CHAT_COOLDOWN_MS = 2 * 60 * 60 * 1000;
export const USER_HOURLY_CEILING = 20;
export const LIFECYCLE_HOURLY_CEILING = USER_HOURLY_CEILING - 1;
export const USER_HOURLY_WINDOW_MS = 60 * 60 * 1000;
export const PRESENCE_WINDOW_MS = 5 * 60 * 1000;
export const ATTENTION_STALE_MS = 24 * 60 * 60 * 1000;
export const PUSH_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const COMPLETED_SWEEP_ATTEMPT_PREFIX = 'run_completed_sweep_attempt:';
export const EMAIL_CLAIM_PREFIX = 'email:';
export const EMAIL_HOURLY_CEILING = 6;

export type PushCategory =
  | 'needs_input'
  | 'blocked'
  | 'run_failed'
  | 'run_completed'
  | 'run_notification'
  | 'bot_decision';

export type PushSuppressionReason =
  | 'not_eligible'
  | 'pipeline'
  | 'presence'
  | 'newer_turn'
  | 'attention_active'
  | 'cooldown'
  | 'rate_ceiling'
  | 'dedupe_claimed'
  | 'delivery_skipped'
  | 'space_policy'
  | 'space_unresolved'
  | 'handoff_uncertain';

export interface CandidateClassificationInput {
  attentionState?: 'needs_input' | 'blocked' | 'clear' | null;
  terminalStatus?:
    | 'SUCCESS'
    | 'FAILURE'
    | 'RUNNING'
    | 'CANCELLED'
    | 'INTERRUPTED';
  settled?: boolean;
}

export function classifyCandidate(
  input: CandidateClassificationInput,
): PushCategory | null {
  if (input.attentionState === 'needs_input') {
    return 'needs_input';
  }
  if (input.attentionState === 'blocked') {
    return 'blocked';
  }
  if (input.terminalStatus === 'FAILURE') {
    return 'run_failed';
  }
  if (input.terminalStatus === 'SUCCESS' && input.settled === true) {
    return 'run_completed';
  }
  return null;
}

export function usesChatCooldown(category: PushCategory): boolean {
  return (
    category !== 'run_completed' &&
    category !== 'run_notification' &&
    category !== 'bot_decision'
  );
}

export function applyCooldown(
  lastSentAt: Date | null,
  now: Date,
): PushSuppressionReason | null {
  return lastSentAt !== null &&
    lastSentAt.getTime() > now.getTime() - CHAT_COOLDOWN_MS
    ? 'cooldown'
    : null;
}

export function applyRateCeiling(
  pushesInWindow: number,
  category: PushCategory,
): PushSuppressionReason | null {
  const ceiling =
    category === 'needs_input' ||
    category === 'blocked' ||
    category === 'bot_decision'
      ? USER_HOURLY_CEILING
      : LIFECYCLE_HOURLY_CEILING;
  return pushesInWindow >= ceiling ? 'rate_ceiling' : null;
}
