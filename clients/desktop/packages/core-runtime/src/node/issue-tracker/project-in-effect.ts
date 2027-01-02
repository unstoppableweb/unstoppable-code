import {
  isIssueTrackerConnection,
  issueTrackerInEffect,
} from '@canopy/protocol/canopy-core';
import { isReservedProjectId } from '@canopy/protocol/chat-targets';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import type { WorkspaceManifestRead } from '../w5/workspace-manifest-repository';
import type { OrganizationIssueTrackerLookup } from './organization-choice';
import type { IssueTrackerInEffectLookup } from './provider';

export function createProjectIssueTrackerInEffect(options: {
  readonly readManifest: (projectId: string) => Promise<WorkspaceManifestRead>;
  readonly readOrganizationChoice?: OrganizationIssueTrackerLookup;
}): IssueTrackerInEffectLookup {
  return async ({ projectId, includesOrganization = true }) => {
    const none = issueTrackerInEffect({ project: null, organization: null });
    if (projectId === null || isReservedProjectId(projectId)) return none;
    const read = await options.readManifest(projectId);
    if (read.authority === 'absent') return none;
    if (read.authority === 'unreadable')
      throw read.error ?? new Error('The project settings are unreadable.');
    const { issueTracker, owner } = read.document;
    const ownership = classifyPersistedWorkspaceOwner(owner);
    if (ownership.kind === 'organization') {
      if (!includesOrganization || options.readOrganizationChoice === undefined)
        return none;
      const { chosen, organizationDefault } =
        await options.readOrganizationChoice(ownership.owner.projectId);
      return issueTrackerInEffect({
        project: chosen,
        organization: organizationDefault,
      });
    }
    if (issueTracker === undefined) return none;
    if (!isIssueTrackerConnection(issueTracker))
      throw new Error("The project's saved issue tracker is unreadable.");
    return issueTrackerInEffect({ project: issueTracker, organization: null });
  };
}
