// CAN-9815: a Bot or Orchestrator routine held by its provider's usage limit
// carries a persisted waiting record. The scheduler (desktop main) and every
// view that shows a routine's status read it through these helpers, so both
// agree on when the record counts and what it says.

import { getModelCatalogProviderLabel } from '@canopy/protocol';
import type { ScheduledActivity } from '../types';

export type UsageHoldProvider = 'claude' | 'codex';
export const USAGE_HOLD_PROVIDERS: readonly UsageHoldProvider[] = [
  'claude',
  'codex',
];

/**
 * A waiting record counts only while the routine is on and the occurrence it
 * holds is still the routine's next run.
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

/**
 * The status a routine shows while its current waiting record holds it, such
 * as "Waiting for Claude reset". Undefined when the record doesn't count or
 * names a provider outside the allow-list, so the normal status shows. No
 * reset time: the record carries none, and no usage is read to show one.
 */
export function usageWaitLabel(
  activity: Pick<ScheduledActivity, 'enabled' | 'nextRunAt' | 'usageLimitWait'>,
): string | undefined {
  if (!usageWaitIsCurrent(activity)) return undefined;
  const provider = USAGE_HOLD_PROVIDERS.find(
    (entry) => entry === activity.usageLimitWait?.provider,
  );
  if (provider === undefined) return undefined;
  return `Waiting for ${getModelCatalogProviderLabel(provider)} reset`;
}
