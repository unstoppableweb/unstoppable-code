import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import { pluginPinsKey, servedAgentDocument } from './agent-parser';
import {
  canManageSharedResource,
  type SharedResourceOwnerRecord,
} from '@/lib/shared-resources/shared-resource-auth';
import type {
  AgentShareOwner,
  AgentShareScope,
  SharedAgentDetail,
  SharedAgentDocument,
  SharedAgentPublicShareInfo,
  SharedAgentSummary,
} from '@canopy/protocol/agents';
import { agentSharePath } from '@canopy/protocol/agents';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import { requiredPipelinePackageClientVersion } from '@canopy/protocol/pipelines';
import type { Prisma } from '../../../generated/client';

export const CUSTOM_AGENT_INCLUDE = {
  createdByUser: {
    select: {
      externalId: true,
      name: true,
      email: true,
    },
  },
  ownerUser: {
    select: {
      externalId: true,
      name: true,
    },
  },
  ownerOrganizationTeam: {
    select: {
      externalId: true,
      name: true,
      organizationId: true,
      organization: {
        select: {
          externalId: true,
          name: true,
        },
      },
    },
  },
  ownerOrganization: {
    select: {
      externalId: true,
      name: true,
    },
  },
  publicShare: {
    select: {
      externalId: true,
      pinnedContentHash: true,
      // CAN-10044 P5: what the link pins is compared with the Agent's pins.
      pinnedAgent: true,
      createdAt: true,
      updatedAt: true,
    },
  },
  packageLink: {
    select: {
      packageId: true,
      package: { select: { digest: true, manifest: true } },
    },
  },
} as const;

export type CustomAgentRecord = Prisma.CustomAgentGetPayload<{
  include: typeof CUSTOM_AGENT_INCLUDE;
}> &
  SharedResourceOwnerRecord;

export function toAgentShareScope(
  agent: Pick<CustomAgentRecord, 'ownerType'>,
): AgentShareScope {
  switch (agent.ownerType ?? 'USER') {
    case 'USER':
      return 'private';
    case 'TEAM':
      return 'team';
    case 'ORGANIZATION':
      return 'organization';
  }
}

export function toAgentOwnerApi(
  agent: Pick<
    CustomAgentRecord,
    | 'ownerType'
    | 'ownerUser'
    | 'createdByUser'
    | 'ownerOrganizationTeam'
    | 'ownerOrganization'
  >,
): AgentShareOwner {
  switch (agent.ownerType ?? 'USER') {
    case 'USER': {
      const ownerUser = agent.ownerUser ?? agent.createdByUser;
      return {
        type: 'user',
        id: ownerUser.externalId,
        name: ownerUser.name,
      };
    }
    case 'TEAM':
      if (!agent.ownerOrganizationTeam) {
        throw new Error('Team-owned Agent is missing owner team');
      }
      if (!agent.ownerOrganizationTeam.organization) {
        throw new Error('Team-owned agent is missing owner organization');
      }
      return {
        type: 'team',
        id: agent.ownerOrganizationTeam.externalId,
        name: agent.ownerOrganizationTeam.name,
        organization: {
          id: agent.ownerOrganizationTeam.organization.externalId,
          name: agent.ownerOrganizationTeam.organization.name,
        },
      };
    case 'ORGANIZATION':
      if (!agent.ownerOrganization) {
        throw new Error(
          'Organization-owned Agent is missing owner organization',
        );
      }
      return {
        type: 'organization',
        id: agent.ownerOrganization.externalId,
        name: agent.ownerOrganization.name,
      };
  }
}

function readAgentDocument(agent: CustomAgentRecord): SharedAgentDocument {
  return agent.rawAgent as unknown as SharedAgentDocument;
}

function toAgentPublicShareInfo(
  agent: CustomAgentRecord,
): SharedAgentPublicShareInfo | null {
  if (!agent.publicShare) return null;
  return {
    externalId: agent.publicShare.externalId,
    pinnedContentHash: agent.publicShare.pinnedContentHash,
    upToDate:
      agent.publicShare.pinnedContentHash === agent.contentHash &&
      pluginPinsKey(agent.publicShare.pinnedAgent) ===
        pluginPinsKey(agent.rawAgent),
    sharePath: agentSharePath(agent.externalId),
    createdAt: agent.publicShare.createdAt.toISOString(),
    updatedAt: agent.publicShare.updatedAt.toISOString(),
  };
}

export function toSharedAgentSummary(
  agent: CustomAgentRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): SharedAgentSummary {
  const document = readAgentDocument(agent);
  return {
    id: agent.externalId,
    name: agent.name,
    modelId: agent.modelId,
    baseModel: agent.baseModel,
    instructionsPreview: document.instructions.slice(0, 200),
    contentHash: agent.contentHash,
    shareScope: toAgentShareScope(agent),
    owner: toAgentOwnerApi(agent),
    createdBy: {
      id: agent.createdByUser.externalId,
      name: agent.createdByUser.name,
      email: agent.createdByUser.email ?? null,
    },
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    canUpdate: canManageSharedResource(currentUser, agent, accessMode),
    canDelete: canManageSharedResource(currentUser, agent, accessMode),
    publicShare: toAgentPublicShareInfo(agent),
  };
}

export function toSharedAgentDetail(
  agent: CustomAgentRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
  options: {
    clientPackageVersion?: number | null;
    readerVersion?: number;
  } = {},
): SharedAgentDetail {
  const packageSummary = toPipelinePackageSummary(agent.packageLink);
  const readable =
    options.clientPackageVersion === undefined ||
    (options.clientPackageVersion !== null &&
      options.clientPackageVersion >=
        requiredPipelinePackageClientVersion(
          agent.packageLink?.package.manifest,
        ));
  const includePackage = packageSummary !== undefined && readable;
  return {
    ...toSharedAgentSummary(agent, currentUser, accessMode),
    agent: servedAgentDocument(
      readAgentDocument(agent),
      options.readerVersion ?? 1,
    ),
    distributionMode: includePackage ? 'package' : 'definition_only',
    ...(includePackage ? { package: packageSummary } : {}),
  };
}
