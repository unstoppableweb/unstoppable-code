import type {
  AiCreditsRoutingState,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  getModelSource,
  getProviderForModel,
} from '@canopy/desktop-shared/types';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';
import {
  type UsageHoldProvider,
  usageWaitIsCurrent,
} from '@canopy/desktop-shared/lib/automation-usage-wait';

export {
  USAGE_HOLD_PROVIDERS,
  type UsageHoldProvider,
} from '@canopy/desktop-shared/lib/automation-usage-wait';

export interface BotRoutineRun {
  model: string | undefined;
  aiCreditsRouting?: AiCreditsRoutingState;
}

export interface UsageHoldDependencies {
  isLocked: (provider: UsageHoldProvider) => boolean;
  routesThroughAiCredits: (
    provider: UsageHoldProvider,
    tabRouting: AiCreditsRoutingState | undefined,
  ) => boolean;
}

export function nativeUsageProvider(
  model: string | undefined,
): UsageHoldProvider | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  const base = parseAgentRouteModelId(trimmed)?.baseModel ?? trimmed;
  const source = getModelSource(base);
  if (source !== undefined)
    return source === 'claude-managed'
      ? 'claude'
      : source === 'codex-managed'
        ? 'codex'
        : undefined;
  if (/^gpt-|^o\d|^codex/i.test(base)) return 'codex';
  const provider = getProviderForModel(base);
  return provider === 'claude' || provider === 'codex' ? provider : undefined;
}

export function usageHoldProvider(
  run: BotRoutineRun,
  deps: UsageHoldDependencies,
): UsageHoldProvider | undefined {
  const provider = nativeUsageProvider(run.model);
  if (provider === undefined || !deps.isLocked(provider)) return undefined;
  if (deps.routesThroughAiCredits(provider, run.aiCreditsRouting))
    return undefined;
  return provider;
}

export function dropStaleUsageWait(activity: ScheduledActivity): boolean {
  if (!activity.usageLimitWait || usageWaitIsCurrent(activity)) return false;
  delete activity.usageLimitWait;
  return true;
}

export function recordUsageWait(
  activity: ScheduledActivity,
  provider: UsageHoldProvider | undefined,
  scheduledFor: string,
  now: Date,
): boolean {
  const current = activity.usageLimitWait;
  if (provider === undefined) {
    if (!current) return false;
    delete activity.usageLimitWait;
    return true;
  }
  if (current?.provider === provider && current.scheduledFor === scheduledFor)
    return false;
  activity.usageLimitWait = {
    provider,
    scheduledFor,
    since:
      current?.scheduledFor === scheduledFor
        ? current.since
        : now.toISOString(),
  };
  return true;
}
