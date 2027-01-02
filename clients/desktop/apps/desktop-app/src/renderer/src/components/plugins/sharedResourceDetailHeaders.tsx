import type { SharedAgentSummary } from '@canopy/execution-engine/types/agent-models';
import type { SharedPluginSummary } from '@canopy/protocol/plugins';
import type { SharedSkillSummary } from '@canopy/protocol/skills';
import type { WorkspaceTemplateShareSummary } from '@canopy/protocol/workspace-templates';
import { getModelDisplayName } from '@canopy/desktop-shared/types';
import { describeAgentBaseModel } from '@canopy/protocol/agents';
import type { MarketplaceDetailPageHeader } from '@canopy/ui-app/capability';
import {
  sharedResourceProvenance,
  sharedResourceProvenanceMeta,
  sharedWorkspaceTemplateProvenance,
  type SharedResourceProvenanceMetaOptions,
} from '@canopy/ui-app/sharing';

export function sharedAgentDetailHeader(
  agent: SharedAgentSummary,
  personalOrganizationId: string | null,
  options?: SharedResourceProvenanceMetaOptions,
): MarketplaceDetailPageHeader {
  return {
    description: `Model preset using ${describeAgentBaseModel(agent.baseModel, getModelDisplayName)}`,
    meta: sharedResourceProvenanceMeta(
      sharedResourceProvenance(
        agent,
        agent.createdBy.name,
        personalOrganizationId,
      ),
      'shared-agent-detail-audience',
      options,
    ),
  };
}

export function sharedBlueprintDetailHeader(
  blueprint: WorkspaceTemplateShareSummary,
  personalOrganizationId: string | null,
): MarketplaceDetailPageHeader {
  return {
    ...(blueprint.description ? { description: blueprint.description } : {}),
    meta: sharedResourceProvenanceMeta(
      sharedWorkspaceTemplateProvenance(blueprint, personalOrganizationId),
      'shared-blueprint-detail-audience',
    ),
  };
}

export function sharedPluginDetailHeader(
  plugin: SharedPluginSummary,
  personalOrganizationId: string | null,
  options?: SharedResourceProvenanceMetaOptions,
): MarketplaceDetailPageHeader {
  return {
    ...(plugin.description ? { description: plugin.description } : {}),
    meta: sharedResourceProvenanceMeta(
      sharedResourceProvenance(
        plugin,
        plugin.createdBy.name,
        personalOrganizationId,
      ),
      'shared-plugin-detail-audience',
      options,
    ),
  };
}

export function sharedSkillDetailHeader(
  skill: SharedSkillSummary,
  personalOrganizationId: string | null,
  options?: SharedResourceProvenanceMetaOptions,
): MarketplaceDetailPageHeader {
  return {
    description: skill.description,
    meta: sharedResourceProvenanceMeta(
      sharedResourceProvenance(
        skill,
        skill.createdBy.name,
        personalOrganizationId,
      ),
      'shared-skill-detail-audience',
      options,
    ),
  };
}
