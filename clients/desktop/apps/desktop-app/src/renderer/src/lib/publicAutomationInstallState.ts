import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import {
  installedCopiesOf,
  type AutomationInstallSourceKind,
} from './automationShareRelationship';

export interface InstalledAutomationByOrigin {
  activityId: string;
  updateAvailable: boolean;
}

export function findInstalledAutomationByOrigin(
  activities: readonly ScheduledActivity[],
  origin: { sourceKind: AutomationInstallSourceKind; remoteId: string },
  contentHash: string,
): InstalledAutomationByOrigin | null {
  const found = installedCopiesOf(activities, origin)[0];
  if (!found?.installedFrom) return null;
  return {
    activityId: found.id,
    updateAvailable: found.installedFrom.contentHash !== contentHash,
  };
}
