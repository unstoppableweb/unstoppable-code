import { normalizeEpochMs } from '@canopy/agent-transcript/lib/epoch-ms';
import { isRecord } from '@canopy/execution-engine/node/lib/type-guards';
import type { AccountUpdateReason } from './generated/v2/AccountUpdateReason';
import type { RateLimitReachedType } from './generated/v2/RateLimitReachedType';

const REACHED_TYPES: ReadonlySet<unknown> = new Set<RateLimitReachedType>([
  'rate_limit_reached',
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
]);
const SAME_ACCOUNT: AccountUpdateReason = 'workspaceRoutingReady';

const resetOf = (window: Record<string, unknown>): number[] => {
  const { resetsAt } = window;
  const at =
    typeof resetsAt === 'number' ? normalizeEpochMs(resetsAt) : undefined;
  return at === undefined ? [] : [at];
};

export interface CodexUsageLimitReset {
  observe(method: string, params: Record<string, unknown>): void;
  clear(): void;
  at(now: number): number | undefined;
}

export function createCodexUsageLimitReset(): CodexUsageLimitReset {
  let resetsAt: number | undefined;
  const observeLimits = (limits: Record<string, unknown>): void => {
    const windows = [limits.primary, limits.secondary].filter(isRecord);
    const usedUp = windows.filter(
      ({ usedPercent }) =>
        typeof usedPercent === 'number' && usedPercent >= 100,
    );
    if (!REACHED_TYPES.has(limits.rateLimitReachedType)) {
      if (windows.length > 0 && usedUp.length === 0) resetsAt = undefined;
      return;
    }
    const last = usedUp.flatMap(resetOf);
    const known = last.length > 0 ? last : windows.flatMap(resetOf);
    if (known.length > 0)
      resetsAt = last.length > 0 ? Math.max(...known) : Math.min(...known);
  };
  return {
    observe: (method, params) => {
      if (method === 'account/updated') {
        if (params.reason !== SAME_ACCOUNT) resetsAt = undefined;
      } else if (
        method === 'account/rateLimits/updated' &&
        isRecord(params.rateLimits)
      )
        observeLimits(params.rateLimits);
    },
    clear: () => {
      resetsAt = undefined;
    },
    at: (now) =>
      resetsAt !== undefined && resetsAt > now ? resetsAt : undefined,
  };
}

export function withCodexUsageLimitReset(
  error: unknown,
  resetsAt: number | undefined,
): unknown {
  return resetsAt !== undefined &&
    isRecord(error) &&
    error.codexErrorInfo === 'usageLimitExceeded'
    ? { ...error, resetsAt }
    : error;
}
