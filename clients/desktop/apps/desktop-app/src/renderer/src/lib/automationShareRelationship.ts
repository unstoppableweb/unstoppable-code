import type {
  AutomationInstalledFromMetadata,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { SharedAutomationSummary } from '@canopy/protocol/automations';
import type { SharedAutomationLocalBadge } from '@/components/automations/SharedAutomationPreview';

export type AutomationInstallSourceKind = NonNullable<
  AutomationInstalledFromMetadata['sourceKind']
>;

export interface AutomationInstallSource {
  sourceKind: AutomationInstallSourceKind;
  remoteId: string;
  contentHash: string;
}

export function installedCopiesOf(
  activities: readonly ScheduledActivity[],
  source: Pick<AutomationInstallSource, 'sourceKind' | 'remoteId'>,
): ScheduledActivity[] {
  return activities.filter(
    (activity) =>
      activity.installedFrom?.remoteId === source.remoteId &&
      (activity.installedFrom.sourceKind ?? 'shared') === source.sourceKind,
  );
}

export function staleCopiesOf(
  activities: readonly ScheduledActivity[],
  source: AutomationInstallSource,
): ScheduledActivity[] {
  return installedCopiesOf(activities, source).filter(
    (activity) => activity.installedFrom?.contentHash !== source.contentHash,
  );
}

export function installStateOf(
  activities: readonly ScheduledActivity[],
  source: AutomationInstallSource,
): 'installed' | 'update-available' | null {
  const copies = installedCopiesOf(activities, source);
  if (copies.length === 0) return null;
  return copies.some(
    (activity) => activity.installedFrom?.contentHash !== source.contentHash,
  )
    ? 'update-available'
    : 'installed';
}

export function localBadgeForSummary(
  summary: Pick<SharedAutomationSummary, 'id' | 'contentHash'>,
  activities: readonly ScheduledActivity[],
): SharedAutomationLocalBadge | null {
  if (activities.some((activity) => activity.remote?.remoteId === summary.id)) {
    return 'shared-by-you';
  }
  return installStateOf(activities, {
    sourceKind: 'shared',
    remoteId: summary.id,
    contentHash: summary.contentHash,
  });
}
