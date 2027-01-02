import { normalizeEpochMs } from '../lib/epoch-ms';
import type { AiCreditsRoutingState } from './types';

export function isAiCreditsRoutingInEffect(
  routing:
    | (Omit<AiCreditsRoutingState, 'activatedAt'> & { activatedAt?: number })
    | undefined,
  input: {
    now: number;
    accountChangedAt?: number;
    subscriptionRestoredAt?: number;
  },
): boolean {
  if (!routing?.active) return false;
  if (routing.scope === 'persistent') return true;
  const resetsAt =
    routing.resetsAt === undefined
      ? undefined
      : normalizeEpochMs(routing.resetsAt);
  if (resetsAt !== undefined && resetsAt <= input.now) {
    return false;
  }
  if (
    input.accountChangedAt !== undefined &&
    (routing.activatedAt ?? 0) < input.accountChangedAt
  ) {
    return false;
  }
  if (
    input.subscriptionRestoredAt !== undefined &&
    (routing.activatedAt ?? 0) < input.subscriptionRestoredAt
  ) {
    return false;
  }
  return true;
}
