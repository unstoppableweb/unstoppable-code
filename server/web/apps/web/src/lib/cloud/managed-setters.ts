import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  isModelLibraryRequiresPurchaseForBrowserUser,
  isModelLibraryRequiresPurchaseForUserId,
} from '@/lib/feature-flags/model-library';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import {
  assertCoreModelAllowedForUser,
  resolvePolicyOwner,
} from '@/lib/model-policy/model-policy-service';
import { resolveModelLibraryAccess } from '@/lib/billing/model-library-access';
import { assertCloudWorkOwner } from './cloud-work-owner';
import {
  CloudGuestModelSelectionError,
  CloudModelLockedError,
} from './model-library-error';
import { loadCloudModelCatalogForUser } from './model-catalog';
import {
  getOwnedChat,
  resolveEffectiveChatModelDefinitionId,
} from './cloud-service';
import {
  readManagedChatSelectionObservation,
  type ManagedChatSelectionObservation,
} from '@/lib/capabilities/capability-hot-swap-service';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';

export {
  readManagedWorktreeFields,
  setManagedWorktreeMetadata,
} from './cloud-worktree-store';
export type { ManagedWorktreeFields } from './cloud-worktree-store';
export {
  readManagedItemGroup,
  assignManagedItemToNamedGroup,
  removeManagedItemFromGroup,
} from './cloud-item-group-service';
export type { ManagedItemGroupFields } from './cloud-item-group-service';
export {
  prepareManagedChatCapabilities,
  commitManagedChatCapabilities,
  readManagedChatSelectionObservation,
} from '@/lib/capabilities/capability-hot-swap-service';
export type {
  ManagedChatSelectionObservation,
  PreparedManagedChatCapabilities,
  PrepareManagedChatCapabilitiesResult,
  ManagedChatCapabilitiesValue,
} from '@/lib/capabilities/capability-hot-swap-service';

export type ManagedCasResult<T> =
  | { status: 'applied'; changed: boolean; value: T }
  | { status: 'conflict'; current: T }
  | { status: 'not_found' };

export type ManagedChatModelUser =
  | number
  | (BrowserFeatureFlagUser & { id: number });

export interface ManagedChatFields {
  title: string | null;
  titleGeneration: number;
  modelDefinitionId: string | null;
  modelSelectionMode: 'MANUAL' | 'AUTO';
  thinkingLevel: string | null;
  fastMode: boolean | null;
  pluginSelectionObservation: ManagedChatSelectionObservation | null;
}

export interface ManagedChatTitleFields {
  title: string | null;
  titleGeneration: number;
}

export interface ManagedChatModelSelectionFields {
  modelDefinitionId: string | null;
  modelSelectionMode: 'MANUAL' | 'AUTO';
  thinkingLevel: string | null;
  fastMode: boolean | null;
}

/**
 * Catalog/policy facts resolved before the write transaction. Bind these to
 * the principal, chat workspace and exact model so a caller cannot reuse a
 * lookup for another account, workspace or selection.
 */
export interface ManagedChatModelFacts {
  readonly userId: number;
  readonly chatExternalId: string;
  readonly workspaceId: number;
  readonly ownerOrganizationId: number | null;
  readonly modelDefinitionId: string | null;
  readonly modelAvailable: boolean;
  readonly modelLibraryRequiresPurchase: boolean;
  /** The library is unlocked for this principal, so `auto` may be chosen. */
  readonly modelLibraryUnlocked: boolean;
  /** The workspace owner's model-routing flag, which `auto` needs. */
  readonly autoRoutingAvailable: boolean;
  readonly guestAllowedCoreModel: boolean;
  readonly thinkingLevels?: readonly string[];
  readonly fastModeSupported?: boolean;
  readonly resolvedAt: number;
}

export interface ManagedChatModelTargetManual {
  kind: 'manual';
  modelDefinitionId: string | null;
}

export interface ManagedChatModelTargetAuto {
  kind: 'auto';
}

const ownedChatSelect = {
  id: true,
  externalId: true,
  workspaceId: true,
  title: true,
  titleGeneration: true,
  modelDefinitionId: true,
  modelSelectionMode: true,
  thinkingLevel: true,
  fastMode: true,
  cloudWorktreeId: true,
  cloudWorktree: {
    select: {
      cloudWorkspaceId: true,
      purgedAt: true,
    },
  },
  workspace: {
    select: {
      archivedAt: true,
      purgedAt: true,
      ownerOrganization: {
        select: {
          id: true,
          externalId: true,
        },
      },
      account: {
        select: {
          userId: true,
          user: {
            select: {
              email: true,
              externalId: true,
              isAnonymous: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.CloudChatSelect;

type OwnedManagedChat = Prisma.CloudChatGetPayload<{
  select: typeof ownedChatSelect;
}>;

interface ManagedChatIdentity {
  userId: number;
  chatExternalId: string;
}

interface ManagedChatReadClient {
  cloudChat: Prisma.TransactionClient['cloudChat'];
}

function userIdFor(user: ManagedChatModelUser): number {
  return typeof user === 'number' ? user : user.id;
}

function selectedModelId(
  chat: Pick<OwnedManagedChat, 'modelDefinitionId'>,
  requested: string | null | undefined,
): string | null {
  return requested === undefined ? chat.modelDefinitionId : requested;
}

async function findOwnedManagedChat(
  client: ManagedChatReadClient,
  identity: ManagedChatIdentity,
): Promise<OwnedManagedChat | null> {
  const chat = await client.cloudChat.findFirst({
    where: {
      externalId: identity.chatExternalId,
      archivedAt: null,
      purgedAt: null,
      provisioningState: 'READY',
      workspace: {
        is: {
          archivedAt: null,
          purgedAt: null,
          account: { is: { userId: identity.userId } },
        },
      },
    },
    select: ownedChatSelect,
  });
  if (
    !chat ||
    (chat.cloudWorktree !== null &&
      (chat.cloudWorktree.cloudWorkspaceId !== chat.workspaceId ||
        chat.cloudWorktree.purgedAt !== null))
  ) {
    return null;
  }
  return chat;
}

async function findOwnedManagedChatForUpdate(
  tx: Prisma.TransactionClient,
  identity: ManagedChatIdentity,
): Promise<OwnedManagedChat | null> {
  const initial = await tx.cloudChat.findFirst({
    where: {
      externalId: identity.chatExternalId,
      archivedAt: null,
      purgedAt: null,
      provisioningState: 'READY',
      workspace: {
        is: {
          archivedAt: null,
          purgedAt: null,
          account: { is: { userId: identity.userId } },
        },
      },
    },
    select: { id: true, workspaceId: true },
  });
  if (!initial) return null;

  // Follow the canonical workspace -> worktree -> chat lock order. The first
  // read only discovers lock keys; settings are read again after the chat lock.
  await tx.$queryRaw`SELECT id FROM cloud_workspaces WHERE id = ${initial.workspaceId} FOR UPDATE`;
  const worktreeProbe = await tx.cloudChat.findFirst({
    where: {
      id: initial.id,
      externalId: identity.chatExternalId,
      workspaceId: initial.workspaceId,
    },
    select: { cloudWorktreeId: true },
  });
  if (!worktreeProbe) return null;
  if (worktreeProbe.cloudWorktreeId !== null) {
    await tx.$queryRaw`SELECT id FROM cloud_worktrees WHERE id = ${worktreeProbe.cloudWorktreeId} AND cloud_workspace_id = ${initial.workspaceId} FOR UPDATE`;
  }
  await tx.$queryRaw`SELECT id FROM cloud_chats WHERE id = ${initial.id} AND external_id = ${identity.chatExternalId} FOR UPDATE`;

  const chat = await findOwnedManagedChat(tx, identity);
  if (
    !chat ||
    chat.workspaceId !== initial.workspaceId ||
    chat.cloudWorktreeId !== worktreeProbe.cloudWorktreeId
  ) {
    return null;
  }
  return chat;
}

function ownedChatWhere(
  chat: OwnedManagedChat,
  userId: number,
): Prisma.CloudChatWhereInput {
  return {
    id: chat.id,
    externalId: chat.externalId,
    workspaceId: chat.workspaceId,
    archivedAt: null,
    purgedAt: null,
    provisioningState: 'READY',
    workspace: {
      is: {
        id: chat.workspaceId,
        archivedAt: null,
        purgedAt: null,
        account: { is: { userId } },
      },
    },
    OR: [
      { cloudWorktreeId: null },
      {
        cloudWorktree: {
          is: {
            cloudWorkspaceId: chat.workspaceId,
            purgedAt: null,
          },
        },
      },
    ],
  };
}

function titleFields(
  chat: Pick<OwnedManagedChat, 'title' | 'titleGeneration'>,
): ManagedChatTitleFields {
  return { title: chat.title, titleGeneration: chat.titleGeneration };
}

function modelFields(
  chat: Pick<
    OwnedManagedChat,
    'modelDefinitionId' | 'modelSelectionMode' | 'thinkingLevel' | 'fastMode'
  >,
): ManagedChatModelSelectionFields {
  return {
    modelDefinitionId: chat.modelDefinitionId,
    modelSelectionMode: chat.modelSelectionMode,
    thinkingLevel: chat.thinkingLevel,
    fastMode: chat.fastMode,
  };
}

function applied<T>(value: T, changed: boolean): ManagedCasResult<T> {
  return { status: 'applied', changed, value };
}

function conflict<T>(current: T): ManagedCasResult<T> {
  return { status: 'conflict', current };
}

function librarySelectionDenied(isGuest: boolean): Error {
  return isGuest
    ? new CloudGuestModelSelectionError()
    : new CloudModelLockedError();
}

/** The model a chat without a stored selection runs on, or null when unknown. */
async function effectiveDefaultModelId(
  userId: number,
  chatExternalId: string,
): Promise<string | null> {
  try {
    const owned = await getOwnedChat(userId, chatExternalId);
    if (owned === null) return null;
    return (
      (await resolveEffectiveChatModelDefinitionId(owned, undefined)) ?? null
    );
  } catch {
    return null;
  }
}

/** Resolve model catalog and policy support before entering the write transaction. */
export async function resolveManagedChatModelFacts(
  user: ManagedChatModelUser,
  args: { chatExternalId: string; modelDefinitionId?: string | null },
): Promise<ManagedChatModelFacts> {
  const userId = userIdFor(user);
  const chat = await findOwnedManagedChat(prisma, {
    userId,
    chatExternalId: args.chatExternalId,
  });
  if (!chat) throw new Error('chat not found');

  const ownerOrganization = chat.workspace.ownerOrganization;
  await assertCloudWorkOwner(user, ownerOrganization);
  const verifiedOwner = verifiedWorkOwnerForWorkspace(ownerOrganization);
  const policyOwner =
    typeof user === 'number'
      ? verifiedOwner
      : await resolvePolicyOwner(user, verifiedOwner);
  const modelLibraryRequiresPurchase =
    typeof user === 'number'
      ? await isModelLibraryRequiresPurchaseForUserId(userId)
      : await isModelLibraryRequiresPurchaseForBrowserUser(
          chat.workspace.account.user,
        );
  const access = await resolveModelLibraryAccess({
    principal: {
      id: userId,
      isGuest: chat.workspace.account.user.isAnonymous,
    },
    owner: verifiedOwner,
    requiresPurchase: modelLibraryRequiresPurchase,
  });

  const modelDefinitionId = selectedModelId(chat, args.modelDefinitionId);
  const explicitlySelected = args.modelDefinitionId !== undefined;
  // A chat without a stored model runs on its effective default, whose
  // options decide its thinking levels and speeds; the selection stays null.
  const capabilityModelId =
    modelDefinitionId ??
    (access === 'unlocked'
      ? await effectiveDefaultModelId(userId, chat.externalId)
      : null);
  const catalog =
    capabilityModelId === null
      ? null
      : await loadCloudModelCatalogForUser(userId, {
          owner: policyOwner,
          workOwner: verifiedOwner,
          modelLibrary: access,
        });
  const capabilityOption =
    capabilityModelId === null
      ? undefined
      : catalog?.models.find((candidate) => candidate.id === capabilityModelId);
  const option = modelDefinitionId === null ? undefined : capabilityOption;

  if (
    explicitlySelected &&
    access !== 'unlocked' &&
    (modelDefinitionId === null || option?.libraryEligibility !== 'available')
  ) {
    throw librarySelectionDenied(chat.workspace.account.user.isAnonymous);
  }

  if (modelDefinitionId !== null) {
    await assertCoreModelAllowedForUser(
      userId,
      modelDefinitionId,
      policyOwner,
      verifiedOwner,
    );
  }

  return {
    userId,
    chatExternalId: chat.externalId,
    workspaceId: chat.workspaceId,
    ownerOrganizationId: ownerOrganization?.id ?? null,
    modelDefinitionId,
    modelAvailable: option !== undefined,
    modelLibraryRequiresPurchase,
    modelLibraryUnlocked: access === 'unlocked',
    autoRoutingAvailable: await isModelRoutingEnabledForBrowserUser(
      chat.workspace.account.user,
    ),
    guestAllowedCoreModel:
      access !== 'unlocked' && option?.libraryEligibility === 'available',
    ...(capabilityOption?.thinkingLevels === undefined
      ? {}
      : { thinkingLevels: capabilityOption.thinkingLevels }),
    ...(capabilityOption?.fastModeSupported === undefined
      ? {}
      : { fastModeSupported: capabilityOption.fastModeSupported }),
    resolvedAt: Date.now(),
  };
}

/** Read the chat settings plus the plugin service's semantic selection token. */
export async function readManagedChatFields(
  tx: Prisma.TransactionClient,
  args: ManagedChatIdentity,
): Promise<ManagedChatFields | null> {
  const chat = await findOwnedManagedChat(tx, args);
  if (!chat) return null;
  return {
    title: chat.title,
    titleGeneration: chat.titleGeneration,
    modelDefinitionId: chat.modelDefinitionId,
    modelSelectionMode: chat.modelSelectionMode,
    thinkingLevel: chat.thinkingLevel,
    fastMode: chat.fastMode,
    pluginSelectionObservation: await readManagedChatSelectionObservation(
      tx,
      args,
    ),
  };
}

/** CAS chat title while advancing the title generation exactly once. */
export async function setManagedChatTitle(
  tx: Prisma.TransactionClient,
  args: ManagedChatIdentity & {
    title: string | null;
    expectedTitleGeneration: number;
  },
): Promise<ManagedCasResult<ManagedChatTitleFields>> {
  const chat = await findOwnedManagedChat(tx, args);
  if (!chat) return { status: 'not_found' };
  if (chat.title === args.title) return applied(titleFields(chat), false);
  if (chat.titleGeneration !== args.expectedTitleGeneration) {
    return conflict(titleFields(chat));
  }

  const update = await tx.cloudChat.updateMany({
    where: {
      ...ownedChatWhere(chat, args.userId),
      titleGeneration: args.expectedTitleGeneration,
    },
    data: {
      title: args.title,
      titleGeneration: { increment: 1 },
    },
  });
  if (update.count === 1) {
    return applied(
      {
        title: args.title,
        titleGeneration: chat.titleGeneration + 1,
      },
      true,
    );
  }

  const latest = await findOwnedManagedChat(tx, args);
  if (!latest) return { status: 'not_found' };
  return latest.title === args.title
    ? applied(titleFields(latest), false)
    : conflict(titleFields(latest));
}

function factsMatchChat(
  facts: ManagedChatModelFacts,
  chat: OwnedManagedChat,
  userId: number,
  modelDefinitionId: string | null,
): boolean {
  return (
    Number.isFinite(facts.resolvedAt) &&
    facts.userId === userId &&
    facts.chatExternalId === chat.externalId &&
    facts.workspaceId === chat.workspaceId &&
    facts.ownerOrganizationId ===
      (chat.workspace.ownerOrganization?.id ?? null) &&
    facts.modelDefinitionId === modelDefinitionId
  );
}

async function ownerStillAuthorized(
  tx: Prisma.TransactionClient,
  chat: OwnedManagedChat,
  userId: number,
): Promise<boolean> {
  const ownerOrganization = chat.workspace.ownerOrganization;
  if (!ownerOrganization) return true;
  const membership = await tx.organizationUser.findFirst({
    where: {
      userId,
      organizationId: ownerOrganization.id,
      organization: { deletedAt: null },
    },
    select: { organizationId: true },
  });
  return membership !== null;
}

async function modelLibraryUnlockedInTransaction(
  tx: Prisma.TransactionClient,
  chat: OwnedManagedChat,
  userId: number,
  requiresPurchase: boolean,
): Promise<boolean> {
  if (chat.workspace.account.user.isAnonymous) return false;
  if (!requiresPurchase) return true;
  const ownerOrganization = chat.workspace.ownerOrganization;
  const billingAccount = ownerOrganization
    ? await tx.billingAccount.findUnique({
        where: { organizationId: ownerOrganization.id },
        select: { modelLibraryUnlockedAt: true },
      })
    : await tx.billingAccount.findUnique({
        where: { userId },
        select: { modelLibraryUnlockedAt: true },
      });
  // Only the owner's own unlock purchase qualifies, matching
  // `resolveModelLibraryAccess`. A paid organization subscription no longer
  // unlocks the library (the tier system is gone).
  return billingAccount?.modelLibraryUnlockedAt != null;
}

function currentModelSelection(
  chat: OwnedManagedChat,
): ManagedChatModelSelectionFields {
  return modelFields(chat);
}

function selectionTarget(
  chat: OwnedManagedChat,
  target: ManagedChatModelTargetManual | ManagedChatModelTargetAuto,
): { modelDefinitionId: string | null; modelSelectionMode: 'MANUAL' | 'AUTO' } {
  return target.kind === 'manual'
    ? {
        modelDefinitionId: target.modelDefinitionId,
        modelSelectionMode: 'MANUAL',
      }
    : {
        modelDefinitionId: chat.modelDefinitionId,
        modelSelectionMode: 'AUTO',
      };
}

function selectionIsTarget(
  chat: OwnedManagedChat,
  target: {
    modelDefinitionId: string | null;
    modelSelectionMode: 'MANUAL' | 'AUTO';
  },
): boolean {
  return (
    chat.modelDefinitionId === target.modelDefinitionId &&
    chat.modelSelectionMode === target.modelSelectionMode
  );
}

/**
 * Recheck the resolved selection facts against the owned row and current DB
 * authorization. This function is transaction-only; it performs no catalog,
 * feature-flag or policy network calls.
 */
export async function setManagedChatModelSelection(
  tx: Prisma.TransactionClient,
  args: {
    user: ManagedChatModelUser;
    chatExternalId: string;
    target: ManagedChatModelTargetManual | ManagedChatModelTargetAuto;
    expected: {
      modelDefinitionId: string | null;
      modelSelectionMode: 'MANUAL' | 'AUTO';
    };
    resolved: ManagedChatModelFacts;
  },
): Promise<ManagedCasResult<ManagedChatModelSelectionFields>> {
  const userId = userIdFor(args.user);
  const identity = { userId, chatExternalId: args.chatExternalId };
  const chat = await findOwnedManagedChatForUpdate(tx, identity);
  if (!chat) return { status: 'not_found' };
  const current = currentModelSelection(chat);
  const target = selectionTarget(chat, args.target);
  const selectedModelId =
    args.target.kind === 'manual'
      ? args.target.modelDefinitionId
      : chat.modelDefinitionId;
  if (!(await ownerStillAuthorized(tx, chat, userId))) {
    return { status: 'not_found' };
  }
  if (selectionIsTarget(chat, target)) return applied(current, false);

  if (
    !factsMatchChat(args.resolved, chat, userId, selectedModelId) ||
    (args.target.kind === 'manual' &&
      selectedModelId !== null &&
      !args.resolved.modelAvailable) ||
    (args.target.kind === 'auto' && !args.resolved.autoRoutingAvailable)
  ) {
    return conflict(current);
  }

  const libraryUnlocked = await modelLibraryUnlockedInTransaction(
    tx,
    chat,
    userId,
    args.resolved.modelLibraryRequiresPurchase,
  );
  if (
    !libraryUnlocked &&
    (args.target.kind === 'auto' ||
      selectedModelId === null ||
      !args.resolved.guestAllowedCoreModel)
  ) {
    return conflict(current);
  }
  if (
    chat.modelDefinitionId !== args.expected.modelDefinitionId ||
    chat.modelSelectionMode !== args.expected.modelSelectionMode
  ) {
    return conflict(current);
  }

  const update = await tx.cloudChat.updateMany({
    where: {
      ...ownedChatWhere(chat, userId),
      modelDefinitionId: args.expected.modelDefinitionId,
      modelSelectionMode: args.expected.modelSelectionMode,
      thinkingLevel: chat.thinkingLevel,
      fastMode: chat.fastMode,
    },
    data: {
      ...target,
      ...(args.target.kind === 'manual' &&
      selectedModelId !== null &&
      args.resolved.thinkingLevels?.length === 0
        ? { thinkingLevel: null }
        : {}),
      ...(args.target.kind === 'manual' &&
      chat.fastMode === true &&
      (selectedModelId === null || args.resolved.fastModeSupported !== true)
        ? { fastMode: false }
        : {}),
    },
  });
  if (update.count === 1) {
    return applied(
      {
        modelDefinitionId: target.modelDefinitionId,
        modelSelectionMode: target.modelSelectionMode,
        thinkingLevel:
          args.target.kind === 'manual' &&
          selectedModelId !== null &&
          args.resolved.thinkingLevels?.length === 0
            ? null
            : chat.thinkingLevel,
        fastMode:
          args.target.kind === 'manual' &&
          chat.fastMode === true &&
          (selectedModelId === null || args.resolved.fastModeSupported !== true)
            ? false
            : chat.fastMode,
      },
      true,
    );
  }

  const latest = await findOwnedManagedChat(tx, identity);
  if (!latest) return { status: 'not_found' };
  const latestFields = currentModelSelection(latest);
  const latestTarget = selectionTarget(latest, args.target);
  return selectionIsTarget(latest, latestTarget)
    ? applied(latestFields, false)
    : conflict(latestFields);
}

/** CAS the sticky thinking override against support for the current model. */
export async function setManagedChatThinkingLevel(
  tx: Prisma.TransactionClient,
  args: ManagedChatIdentity & {
    thinkingLevel: string | null;
    expectedThinkingLevel: string | null;
    resolved: ManagedChatModelFacts;
  },
): Promise<ManagedCasResult<{ thinkingLevel: string | null }>> {
  const chat = await findOwnedManagedChatForUpdate(tx, args);
  if (!chat) return { status: 'not_found' };
  const current = { thinkingLevel: chat.thinkingLevel };
  if (!(await ownerStillAuthorized(tx, chat, args.userId))) {
    return { status: 'not_found' };
  }
  if (chat.thinkingLevel === args.thinkingLevel) return applied(current, false);
  if (
    !factsMatchChat(args.resolved, chat, args.userId, chat.modelDefinitionId) ||
    (args.thinkingLevel !== null &&
      !args.resolved.thinkingLevels?.includes(args.thinkingLevel))
  ) {
    return conflict(current);
  }
  if (chat.thinkingLevel !== args.expectedThinkingLevel)
    return conflict(current);

  const update = await tx.cloudChat.updateMany({
    where: {
      ...ownedChatWhere(chat, args.userId),
      thinkingLevel: args.expectedThinkingLevel,
      modelDefinitionId: chat.modelDefinitionId,
      modelSelectionMode: chat.modelSelectionMode,
    },
    data: { thinkingLevel: args.thinkingLevel },
  });
  if (update.count === 1) {
    return applied({ thinkingLevel: args.thinkingLevel }, true);
  }
  const latest = await findOwnedManagedChat(tx, args);
  if (!latest) return { status: 'not_found' };
  const latestFields = { thinkingLevel: latest.thinkingLevel };
  return latest.thinkingLevel === args.thinkingLevel
    ? applied(latestFields, false)
    : conflict(latestFields);
}

/** CAS fast-mode state against explicit support for the current model. */
export async function setManagedChatFastMode(
  tx: Prisma.TransactionClient,
  args: ManagedChatIdentity & {
    fastMode: boolean;
    expectedFastMode: boolean | null;
    resolved: ManagedChatModelFacts;
  },
): Promise<ManagedCasResult<{ fastMode: boolean | null }>> {
  const chat = await findOwnedManagedChatForUpdate(tx, args);
  if (!chat) return { status: 'not_found' };
  const current = { fastMode: chat.fastMode };
  if (!(await ownerStillAuthorized(tx, chat, args.userId))) {
    return { status: 'not_found' };
  }
  if ((chat.fastMode ?? false) === args.fastMode)
    return applied(current, false);
  if (
    !factsMatchChat(args.resolved, chat, args.userId, chat.modelDefinitionId) ||
    (args.fastMode && args.resolved.fastModeSupported !== true)
  ) {
    return conflict(current);
  }
  if (chat.fastMode !== args.expectedFastMode) return conflict(current);

  const update = await tx.cloudChat.updateMany({
    where: {
      ...ownedChatWhere(chat, args.userId),
      fastMode: args.expectedFastMode,
      modelDefinitionId: chat.modelDefinitionId,
      modelSelectionMode: chat.modelSelectionMode,
    },
    data: { fastMode: args.fastMode },
  });
  if (update.count === 1) return applied({ fastMode: args.fastMode }, true);
  const latest = await findOwnedManagedChat(tx, args);
  if (!latest) return { status: 'not_found' };
  const latestFields = { fastMode: latest.fastMode };
  return (latest.fastMode ?? false) === args.fastMode
    ? applied(latestFields, false)
    : conflict(latestFields);
}
