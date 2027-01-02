import type { PipelineContextResource } from '@canopy/desktop-shared/node/background-execution-context';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';

type ActivityProvenance = Pick<
  ScheduledActivity,
  'id' | 'installedFrom' | 'publicInstallContext'
>;

export function isContextOwnedInstall(
  installedFrom: ScheduledActivity['installedFrom'],
): boolean {
  return (
    installedFrom?.sourceKind === 'public' ||
    installedFrom?.sourceKind === 'curated'
  );
}

export function isForeignAutomationDefinition(
  activity: Pick<ScheduledActivity, 'installedFrom'>,
): boolean {
  return Boolean(activity.installedFrom);
}

export function publicInstallOwner(
  activity: Pick<ScheduledActivity, 'publicInstallContext'>,
): ResourceOwner | { shareScope: 'private' } | undefined {
  if (activity.publicInstallContext === undefined)
    return { shareScope: 'private' };
  const context = parseWorkspaceContext(activity.publicInstallContext);
  if (!context) return undefined;
  return context.kind === 'organization'
    ? { type: 'organization', id: context.organizationId, name: null }
    : { shareScope: 'private' };
}

export function automationDefinitionResource(
  activity: ActivityProvenance,
): PipelineContextResource {
  if (!activity.installedFrom) return { owner: { shareScope: 'private' } };
  if (isContextOwnedInstall(activity.installedFrom))
    return { owner: publicInstallOwner(activity) };
  return {
    owner: undefined,
    requiresHostAuthorization: true,
    capabilities: { installedAutomation: { id: activity.id } },
  };
}
