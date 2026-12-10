// CAN-9815: a due Bot or Orchestrator routine waits while the usage limit of
// the provider it runs on is on, then runs once when the CAN-9814 lock
// releases. The scheduler (`runDueCheck`) keeps the routine due at the held
// occurrence; this module decides whether to hold (rule P) and keeps the
// persisted waiting record (rule V). It makes no usage read of its own.
//
// Rule P is a heuristic over what the run is expected to start on: a native
// Claude or Codex subscription model, not routed through AI Credits. Anything
// it can't read is not held, so the routine runs as it did before.

import type {
  AiCreditsRoutingState,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  getModelSource,
  getProviderForModel,
} from '@canopy/desktop-shared/types';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';

export type UsageHoldProvider = 'claude' | 'codex';
export const USAGE_HOLD_PROVIDERS: readonly UsageHoldProvider[] = [
  'claude',
  'codex',
];

/** What a due Bot routine's run starts on, as the scheduler read it. */
export interface BotRoutineRun {
  model: string | undefined;
  /** The destination chat's AI Credits routing, for a send to a chat. */
  aiCreditsRouting?: AiCreditsRoutingState;
}

export interface UsageHoldDependencies {
  isLocked: (provider: UsageHoldProvider) => boolean;
  /** Whether a send on `provider` would route through AI Credits now. */
  routesThroughAiCredits: (
    provider: UsageHoldProvider,
    tabRouting: AiCreditsRoutingState | undefined,
  ) => boolean;
}

/**
 * The native subscription a model is billed to: a Claude- or Codex-managed
 * model (an Agent route by its base model). AI gateway, Ollama, other
 * harnesses and unknown models are not, so they never wait. A model the host
 * catalog doesn't list is read as automation dispatch reads it.
 */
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

/** Rule P: the locked provider a Bot routine's run waits for, if any. */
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

/**
 * Rule V: a waiting record counts only while the routine is on and the
 * occurrence it holds is still the routine's next run.
 */
export function usageWaitIsCurrent(
  activity: Pick<ScheduledActivity, 'enabled' | 'nextRunAt' | 'usageLimitWait'>,
): boolean {
  const wait = activity.usageLimitWait;
  return (
    wait !== undefined &&
    activity.enabled &&
    wait.scheduledFor === activity.nextRunAt
  );
}

/** Drops a record that no longer counts. Returns whether it changed. */
export function dropStaleUsageWait(activity: ScheduledActivity): boolean {
  if (!activity.usageLimitWait || usageWaitIsCurrent(activity)) return false;
  delete activity.usageLimitWait;
  return true;
}

/**
 * Sets the waiting record for a held occurrence, or drops it when the
 * routine is not held. Writes only on a change, so a routine that keeps
 * waiting doesn't rewrite the file every tick. Returns whether it changed.
 */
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
