import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  canManageSharedResource,
  type SharedResourceOwnerRecord,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  SHARED_AUTOMATION_READER_VERSION,
  automationSharePath,
  validatePipelinePluginPins,
  type SharedAutomationPublicShareInfo,
  validateSharedAutomationDocument,
  type AutomationShareOwner,
  type AutomationShareScope,
  type SharedAutomationDetail,
  type SharedAutomationDocument,
  type SharedAutomationSummary,
} from '@canopy/protocol/automations';
import type { PinnedShareablePluginRef } from '@canopy/protocol/plugins';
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
  readerVersion = 1,
): SharedAutomationDocument {
  // CAN-10044 rules A1/A4: only a pin-reading reader parses pins, so a bad
  // stored pin never hides a share from earlier readers.
  const result = validateSharedAutomationDocument(automation.rawAutomation, {
    keepPluginPins: readerVersion >= SHARED_AUTOMATION_READER_VERSION,
  });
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
  readerVersion = 1,
): SharedAutomationDetail {
  const document = readStoredAutomationDocument(automation, readerVersion);
  return {
    ...toSharedAutomationSummary(automation, currentUser, accessMode),
    automation: document,
    ...(readerVersion >= SHARED_AUTOMATION_READER_VERSION
      ? storedPipelinePluginPins(
          automation.pipelinePluginPins,
          document,
          automation.contentHash,
        )
      : {}),
  };
}

/**
 * CAN-10044 rule B1: what the pins column stores. The pins are kept with
 * the content hash they were reviewed with.
 */
export function storedPipelinePluginPinsValue(
  contentHash: string,
  pins: PinnedShareablePluginRef[],
): { contentHash: string; pins: PinnedShareablePluginRef[] } {
  return { contentHash, pins };
}

/**
 * CAN-10044 rules B1/A4: the stored workflow plugin pins a pin-reading
 * reader gets beside the document. Checked as they are read: pins stored
 * for other content (a writer that doesn't know the column changed it),
 * pins that aren't valid, or a document that isn't a workflow give none,
 * so that reader installs as an earlier one does.
 */
export function storedPipelinePluginPins(
  value: unknown,
  document: SharedAutomationDocument,
  contentHash: string,
): Pick<SharedAutomationDetail, 'pipelinePluginPins'> {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('contentHash' in value) ||
    !('pins' in value) ||
    value.contentHash !== contentHash ||
    document.action.type !== 'worktree_pipeline'
  )
    return {};
  const pins = validatePipelinePluginPins(value.pins);
  return pins.ok && pins.value.length > 0
    ? { pipelinePluginPins: pins.value }
    : {};
}
