import { shareAudienceLabelText } from '@canopy/ui-shared/components';
import type {
  PipelineShareOwner,
  PipelineShareScope,
} from '@canopy/execution-engine/types/pipeline';

interface ScopeMeta {
  label: string;
  badgeClass: string;
}

export type PipelineDisplayScope = 'shared' | 'team' | 'organization';

export const PIPELINE_SCOPE_META: Record<PipelineDisplayScope, ScopeMeta> = {
  shared: {
    label: 'Shared',
    badgeClass: 'bg-success-subtle fg-success',
  },
  team: {
    label: 'Team',
    badgeClass: 'bg-info-subtle fg-info',
  },
  organization: {
    label: 'Organization',
    badgeClass: 'bg-warning-subtle fg-warning',
  },
};

export function normalizePipelineShareScope(
  shareScope: PipelineShareScope | undefined,
): PipelineDisplayScope {
  if (shareScope === 'team' || shareScope === 'organization') {
    return shareScope;
  }
  return 'shared';
}

export function getPipelineScopeBadgeLabel(
  shareScope: PipelineShareScope | undefined,
  owner?: PipelineShareOwner,
  personalOrganizationId: string | null = null,
): string {
  const scope = normalizePipelineShareScope(shareScope);
  return scope === 'shared'
    ? 'Shared'
    : shareAudienceLabelText(
        scope,
        undefined,
        owner?.type === 'organization' && owner.id === personalOrganizationId,
      );
}

export function getPipelineScopeBadgeTooltipLines(
  shareScope: PipelineShareScope | undefined,
  owner: PipelineShareOwner | undefined,
  personalOrganizationId: string | null = null,
): string[] {
  if (owner?.type === 'organization' && owner.id === personalOrganizationId)
    return ['Personal'];
  const scope = normalizePipelineShareScope(shareScope);
  if (scope === 'shared') return [];
  if (scope === 'team') {
    if (owner && owner.type === 'team' && owner.name) {
      return [owner.name, owner.organization.name];
    }
    return ['Team'];
  }
  if (owner && owner.type === 'organization' && owner.name) {
    return [owner.name];
  }
  return ['Organization'];
}
