import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  canManageSharedResource,
  type SharedResourceOwnerRecord,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  automationSharePath,
  type SharedAutomationPublicShareInfo,
  validateSharedAutomationDocument,
  type AutomationShareOwner,
  type AutomationShareScope,
  type SharedAutomationDetail,
  type SharedAutomationDocument,
  type SharedAutomationSummary,
} from '@canopy/protocol/automations';
import type { Prisma } from '../../../generated/client';

export const AUTOMATION_INCLUDE = {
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
  savedFromAutomation: {
    select: {
      externalId: true,
    },
  },
  publicShare: {
    select: {
      externalId: true,
      pinnedContentHash: true,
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

export type AutomationRecord = Prisma.AutomationGetPayload<{
  include: typeof AUTOMATION_INCLUDE;
}> &
  SharedResourceOwnerRecord;

export function toAutomationShareScope(
  automation: Pick<AutomationRecord, 'ownerType'>,
): AutomationShareScope {
  switch (automation.ownerType ?? 'USER') {
    case 'USER':
      return 'private';
    case 'TEAM':
      return 'team';
    case 'ORGANIZATION':
      return 'organization';
  }
}

export function toAutomationOwnerApi(
  automation: Pick<
    AutomationRecord,
    | 'ownerType'
    | 'ownerUser'
    | 'createdByUser'
    | 'ownerOrganizationTeam'
    | 'ownerOrganization'
  >,
): AutomationShareOwner {
  switch (automation.ownerType ?? 'USER') {
    case 'USER': {
      const ownerUser = automation.ownerUser ?? automation.createdByUser;
      return {
        type: 'user',
        id: ownerUser.externalId,
        name: ownerUser.name,
      };
    }
    case 'TEAM':
      if (!automation.ownerOrganizationTeam) {
        throw new Error('Team-owned Automation is missing owner team');
      }
      if (!automation.ownerOrganizationTeam.organization) {
        throw new Error('Team-owned automation is missing owner organization');
      }
      return {
        type: 'team',
        id: automation.ownerOrganizationTeam.externalId,
        name: automation.ownerOrganizationTeam.name,
        organization: {
          id: automation.ownerOrganizationTeam.organization.externalId,
          name: automation.ownerOrganizationTeam.organization.name,
        },
      };
    case 'ORGANIZATION':
      if (!automation.ownerOrganization) {
        throw new Error(
          'Organization-owned Automation is missing owner organization',
        );
      }
      return {
        type: 'organization',
        id: automation.ownerOrganization.externalId,
        name: automation.ownerOrganization.name,
      };
  }
}

/**
 * Read the stored document back through the protocol validator instead of a
 * type assertion: a corrupted or hand-edited row fails loudly here rather
 * than crossing the API (and, downstream, the Datastream) boundary with
 * unvalidated content.
 */
export function readStoredAutomationDocument(
  automation: Pick<AutomationRecord, 'rawAutomation'>,
): SharedAutomationDocument {
  const result = validateSharedAutomationDocument(automation.rawAutomation);
  if (!result.ok) {
    throw new Error(`Stored automation document is invalid: ${result.error}`);
  }
  return result.document;
}

export function toAutomationPublicShareInfo(
  automation: AutomationRecord,
): SharedAutomationPublicShareInfo | null {
  if (!automation.publicShare) return null;
  return {
    externalId: automation.publicShare.externalId,
    pinnedContentHash: automation.publicShare.pinnedContentHash,
    upToDate:
      automation.publicShare.pinnedContentHash === automation.contentHash,
    sharePath: automationSharePath(automation.externalId),
    createdAt: automation.publicShare.createdAt.toISOString(),
    updatedAt: automation.publicShare.updatedAt.toISOString(),
  };
}

export function toSharedAutomationSummary(
  automation: AutomationRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): SharedAutomationSummary {
  // Trigger kind / action type come from the stored document (the source of
  // truth); the denormalized columns exist for DB-side filtering only.
  const document = readStoredAutomationDocument(automation);
  return {
    id: automation.externalId,
    name: automation.name,
    description: automation.description,
    triggerKind: document.trigger.kind,
    actionType: document.action.type,
    contentHash: automation.contentHash,
    shareScope: toAutomationShareScope(automation),
    owner: toAutomationOwnerApi(automation),
    createdBy: {
      id: automation.createdByUser.externalId,
      name: automation.createdByUser.name,
      email: automation.createdByUser.email ?? null,
    },
    createdAt: automation.createdAt.toISOString(),
    updatedAt: automation.updatedAt.toISOString(),
    canUpdate: canManageSharedResource(currentUser, automation, accessMode),
    canDelete: canManageSharedResource(currentUser, automation, accessMode),
    publicShare: toAutomationPublicShareInfo(automation),
    ...(automation.savedFromAutomation && automation.savedFromContentHash
      ? {
          savedFrom: {
            automationId: automation.savedFromAutomation.externalId,
            contentHash: automation.savedFromContentHash,
          },
        }
      : {}),
  };
}

export function toSharedAutomationDetail(
  automation: AutomationRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): SharedAutomationDetail {
  return {
    ...toSharedAutomationSummary(automation, currentUser, accessMode),
    automation: readStoredAutomationDocument(automation),
  };
}
