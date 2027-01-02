import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { createFreshCoalescer } from '../coalesce-fresh';
import type { OrgProjectLinksWorkspace } from '../org-projects/links-service';
import {
  ResourceContextRefusal,
  type ResourceContextTarget,
} from './resource-context-guard';

export type ProjectOrgLinkResolver = (
  projectId: string,
  organizationId: string,
) => Promise<'linked' | 'unlinked' | 'unknown'>;

export function createResourceContextTargetResolver(options: {
  readonly workspaces: () => Promise<readonly OrgProjectLinksWorkspace[]>;
  readonly personalOrgLink?: ProjectOrgLinkResolver;
}): (
  projectId: string,
  context: WorkspaceContext,
) => Promise<ResourceContextTarget | null> {
  const unknown = (): ResourceContextRefusal =>
    new ResourceContextRefusal('unknown-provenance', false, false);
  const coalesce = createFreshCoalescer<readonly OrgProjectLinksWorkspace[]>();
  return async (projectId, context) => {
    if (
      isBotProjectId(projectId) ||
      projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      projectId === PIPELINE_EDITOR_PROJECT_ID
    )
      return null;
    const listed = await coalesce('workspaces', options.workspaces).catch(
      () => {
        throw unknown();
      },
    );
    const workspace = listed.find(({ id }) => id === projectId);
    if (!workspace)
      throw new ResourceContextRefusal('unsupported-target', false);
    const { owner } = workspace;
    if (owner?.type === 'malformed') throw unknown();
    if (owner)
      return {
        workspaceOwner: {
          kind: 'organization',
          organizationId: owner.organizationId,
        },
      };
    const workspaceOwner = { kind: 'personal' } as const;
    if (context.kind !== 'organization' || workspace.type !== 'single-repo')
      return { workspaceOwner };
    const { organizationId } = context;
    const link =
      (await options.personalOrgLink?.(projectId, organizationId)) ?? 'unknown';
    if (link === 'unknown') throw unknown();
    return {
      workspaceOwner,
      linkedOrganizationIds: link === 'linked' ? [organizationId] : [],
    };
  };
}
