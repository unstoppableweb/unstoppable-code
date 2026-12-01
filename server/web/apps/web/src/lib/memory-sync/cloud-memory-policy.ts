import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { cloudMemoryUseEnabled } from './cloud-use-consent';
import { projectMemorySyncMode } from './settings-service';

export interface CloudMemoryAdmissionFence {
  readonly chatId: string;
  readonly workspaceId: number;
  readonly worktreeId: number | null;
  readonly coreSessionId: string;
  readonly sandboxId: string;
  readonly providerSessionId: string;
  readonly clientRequestId: string;
  readonly coreTurnId: string;
  readonly coreTurnRevision: number;
  /** Current Core run source, read at admission rather than stored at acceptance. */
  readonly coreSourceKey: string;
  readonly coreMessageId: string;
}

/**
 * Server-owned admission facts, never request or model params. The admission
 * adapter must bind them to the accepted turn, not lastTurnSenderUserId (which
 * can describe an earlier turn). Unknown project identity is NOT no project.
 * CAN-5640 supplies this adapter and the sandbox qualification before delivery.
 */
export interface CloudMemoryAdmission {
  /** Evidence for rechecking the exact turn under database locks. */
  readonly fence?: CloudMemoryAdmissionFence;
  readonly chatKind: 'normal' | 'code' | 'unknown';
  /** Accepted execution engine; never infer it from chat kind or selected model. */
  readonly engine: 'tool-loop' | 'harness' | 'unknown';
  readonly ownerUserId: number;
  readonly actorUserId: number | null;
  readonly ownerIsGuest: boolean;
  readonly ownerIsActive: boolean;
  readonly audience: 'owner-only' | 'shared' | 'unknown';
  readonly execution: 'root' | 'delegated' | 'unmanaged';
  readonly project:
    | { readonly kind: 'none' }
    | { readonly kind: 'tracked'; readonly projectId: string }
    | { readonly kind: 'unresolved' };
  /** Current saved work owner's organization, not a preferred membership. */
  readonly organizationId: number | null;
  /**
   * False until HOME/files, provider context, restores and all sibling sessions
   * are qualified for this owner and consent generation. A denial requires the
   * caller to stop generation until old context is withdrawn, not just omit a
   * new prompt block. The trusted adapter qualifies fresh exclusive roots only.
   */
  readonly isolatedForCurrentOwner: boolean;
}

export const CLOUD_MEMORY_SCOPE_SELECT = {
  id: true,
  externalId: true,
  kind: true,
  projectExternalId: true,
  revision: true,
  changeSeq: true,
  feedGeneration: true,
} satisfies Prisma.MemoryScopeSelect;

export type CloudMemoryScopeRow = Prisma.MemoryScopeGetPayload<{
  select: typeof CLOUD_MEMORY_SCOPE_SELECT;
}>;

/** One row establishes consent and modes for the same authorization revision. */
export const CLOUD_MEMORY_SETTINGS_SELECT = {
  id: true,
  revision: true,
  enabled: true,
  userScopeMode: true,
  defaultProjectScopeMode: true,
  cloudAgentUseAllowed: true,
} satisfies Prisma.MemorySyncSettingsSelect;

export type CloudMemorySettingsSnapshot = Prisma.MemorySyncSettingsGetPayload<{
  select: typeof CLOUD_MEMORY_SETTINGS_SELECT;
}>;

export type CloudMemoryDecision =
  | {
      readonly kind: 'allowed';
      readonly settingsId: number;
      readonly consentRevision: number;
      readonly scopes: readonly CloudMemoryScopeRow[];
    }
  | {
      readonly kind: 'none';
      readonly reason:
        | 'identity'
        | 'audience'
        | 'execution'
        | 'isolation'
        | 'project'
        | 'organization'
        | 'private-memory'
        | 'disabled'
        | 'consent'
        | 'policy-unavailable';
    };

export type CloudMemoryReadAuthorization = Extract<
  CloudMemoryDecision,
  { kind: 'allowed' }
>;

/** A decision is admission-local and must never be reused by another turn. */
export async function resolveCloudMemoryScope(
  admission: CloudMemoryAdmission,
): Promise<CloudMemoryDecision> {
  if (
    !admission.ownerIsActive ||
    admission.ownerIsGuest ||
    admission.actorUserId === null ||
    admission.actorUserId !== admission.ownerUserId
  )
    return { kind: 'none', reason: 'identity' };
  if (admission.audience !== 'owner-only')
    return { kind: 'none', reason: 'audience' };
  if (admission.execution !== 'root')
    return { kind: 'none', reason: 'execution' };
  if (!admission.isolatedForCurrentOwner)
    return { kind: 'none', reason: 'isolation' };
  if (admission.project.kind === 'unresolved')
    return { kind: 'none', reason: 'project' };
  try {
    if (!(await cloudMemoryUseEnabled(admission.ownerUserId)))
      return { kind: 'none', reason: 'disabled' };
    const settings = await prisma.memorySyncSettings.findUnique({
      where: { userId: admission.ownerUserId },
      select: CLOUD_MEMORY_SETTINGS_SELECT,
    });
    return await resolveCloudMemoryScopeWithSettings(
      admission,
      settings,
      prisma,
    );
  } catch {
    return { kind: 'none', reason: 'policy-unavailable' };
  }
}

/** Database-only scope policy for admission already checked by the caller. */
export async function resolveCloudMemoryScopeWithSettings(
  admission: CloudMemoryAdmission,
  settings: CloudMemorySettingsSnapshot | null,
  tx: Prisma.TransactionClient,
): Promise<CloudMemoryDecision> {
  try {
    if (settings?.cloudAgentUseAllowed !== true)
      return { kind: 'none', reason: 'consent' };
    if (!settings.enabled) return { kind: 'none', reason: 'disabled' };
    if (admission.organizationId !== null) {
      const membership = await tx.organizationUser.findFirst({
        where: {
          userId: admission.ownerUserId,
          organizationId: admission.organizationId,
          organization: { deletedAt: null },
        },
        select: { userId: true },
      });
      if (membership === null) return { kind: 'none', reason: 'organization' };
    }
    let projectScope: CloudMemoryScopeRow | null = null;
    if (admission.project.kind === 'tracked') {
      const access = await resolveTrackedWorkspaceAccess(
        { id: admission.ownerUserId },
        admission.project.projectId,
        'READ_ACTIVITY',
        tx,
      );
      if (
        !access.ok ||
        access.workspace.state !== 'ACTIVE' ||
        access.workspace.ownerOrganizationId !== admission.organizationId
      )
        return { kind: 'none', reason: 'project' };
      // Undefined is unknown policy, not an implicit public-memory project.
      if (access.workspace.privateMemory !== false)
        return { kind: 'none', reason: 'private-memory' };
      if (
        (await projectMemorySyncMode(
          admission.ownerUserId,
          access.workspace.id,
          {
            defaultProjectScope:
              settings.defaultProjectScopeMode === 'SYNC'
                ? 'sync'
                : 'device_only',
          },
          tx,
        )) === 'sync'
      ) {
        projectScope = await tx.memoryScope.findFirst({
          where: {
            userId: admission.ownerUserId,
            kind: 'PROJECT',
            projectExternalId: access.workspace.externalId,
            syncState: 'ACTIVE',
          },
          select: CLOUD_MEMORY_SCOPE_SELECT,
        });
      }
    }
    const userScope =
      settings.userScopeMode === 'SYNC'
        ? await tx.memoryScope.findFirst({
            where: {
              userId: admission.ownerUserId,
              kind: 'USER',
              syncState: 'ACTIVE',
            },
            select: CLOUD_MEMORY_SCOPE_SELECT,
          })
        : null;
    return {
      kind: 'allowed',
      settingsId: settings.id,
      consentRevision: settings.revision,
      scopes: [userScope, projectScope].flatMap((scope) =>
        scope === null ? [] : [scope],
      ),
    };
  } catch {
    // Includes settings, membership, project policy and scope lookup failures.
    return { kind: 'none', reason: 'policy-unavailable' };
  }
}
