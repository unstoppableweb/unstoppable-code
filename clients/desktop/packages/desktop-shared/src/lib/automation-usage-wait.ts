import { getModelCatalogProviderLabel } from '@canopy/protocol';
import { usageWaitIsCurrent } from '@canopy/protocol/automations';
import type { ScheduledActivity } from '../types';

export type UsageHoldProvider = 'claude' | 'codex';
export { usageWaitIsCurrent } from '@canopy/protocol/automations';

export const USAGE_HOLD_PROVIDERS: readonly UsageHoldProvider[] = [
  'claude',
  'codex',
];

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
