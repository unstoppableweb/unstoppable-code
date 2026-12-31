import type { WorkspaceTemplateShareSummary } from '@canopy/protocol/workspace-templates';
import {
  existingShareAudienceLabel,
  type ExistingShareAudienceLabel,
  type ExistingShareFacts,
  type ExistingShareOwner,
} from './deriveExistingShare';

export interface SharedResourceProvenance {
  readonly author: string | null;
  readonly organizationName: string | null;
  readonly audience: ExistingShareAudienceLabel | null;
}

export function sharedResourceOrganizationName(
  owner: ExistingShareOwner | null | undefined,
  audience: ExistingShareAudienceLabel | null,
): string | null {
  if (audience?.personal) return null;
  const name =
    owner?.type === 'organization'
      ? owner.name
      : owner?.type === 'team'
        ? owner.organization?.name
        : null;
  return name?.trim() || null;
}

export function sharedResourceProvenance(
  facts: ExistingShareFacts,
  author: string | null | undefined,
  personalOrganizationId: string | null = null,
): SharedResourceProvenance {
  const audience = existingShareAudienceLabel(facts, personalOrganizationId);
  return {
    author: author?.trim() || null,
    organizationName: sharedResourceOrganizationName(facts.owner, audience),
    audience,
  };
}

export function sharedWorkspaceTemplateProvenance(
  template: Pick<
    WorkspaceTemplateShareSummary,
    'audience' | 'owner' | 'createdBy'
  >,
  personalOrganizationId: string | null = null,
): SharedResourceProvenance {
  const audience: ExistingShareAudienceLabel = {
    audience:
      template.audience === 'TEAM'
        ? 'team'
        : template.audience === 'ORGANIZATION'
          ? 'organization'
          : 'public',
    personal:
      template.audience === 'ORGANIZATION' &&
      template.owner.type === 'organization' &&
      template.owner.id === personalOrganizationId,
    ...(template.audience === 'TEAM' && template.owner.type === 'team'
      ? { teamName: template.owner.name ?? undefined }
      : {}),
  };
  return {
    author: template.createdBy.name?.trim() || null,
    organizationName: sharedResourceOrganizationName(template.owner, audience),
    audience,
  };
}
