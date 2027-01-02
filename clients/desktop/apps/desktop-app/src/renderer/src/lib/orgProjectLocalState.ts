import type { OrgProjectSetupProgress } from '@canopy/protocol/org-projects';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import type { OrgProjectLocalStatus } from '@canopy/ui-app/settings/organization/organization-settings-slots';

export const ORG_PROJECT_SETTING_UP_MESSAGE = 'Setting up the project';
export const ORG_PROJECT_SETUP_FAILED_MESSAGE = 'Project setup failed';

export interface OrgProjectLocalStateInputs {
  readonly organizationId: string;
  readonly localProjects: readonly Pick<SidebarItem, 'owner'>[];
  readonly linkedProjectIds: readonly string[];
  readonly linkedAfterListing?: readonly string[];
  readonly setupProgress: Readonly<Record<string, OrgProjectSetupProgress>>;
}

export function deriveOrgProjectLocalStatuses({
  organizationId,
  localProjects,
  linkedProjectIds,
  linkedAfterListing = [],
  setupProgress,
}: OrgProjectLocalStateInputs): Map<string, OrgProjectLocalStatus> {
  const statuses = new Map<string, OrgProjectLocalStatus>();
  const ready: OrgProjectLocalStatus = { state: 'ready' };
  for (const local of localProjects) {
    if (local.owner?.organizationId === organizationId)
      statuses.set(local.owner.projectId, ready);
  }
  for (const projectId of [...linkedProjectIds, ...linkedAfterListing])
    statuses.set(projectId, ready);
  for (const progress of Object.values(setupProgress)) {
    if (progress.state === 'claiming' || progress.state === 'materializing')
      statuses.set(progress.projectId, {
        state: 'setting-up',
        message: progress.message ?? ORG_PROJECT_SETTING_UP_MESSAGE,
      });
    else if (progress.state === 'failed')
      statuses.set(progress.projectId, {
        state: 'failed',
        message: progress.message ?? ORG_PROJECT_SETUP_FAILED_MESSAGE,
      });
  }
  return statuses;
}
