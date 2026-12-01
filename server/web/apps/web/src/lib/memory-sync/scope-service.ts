import {
  MEMORY_SYNC_QUOTAS,
  type MemoryScopeRecord,
  type MemoryScopeRef,
  type MemorySyncSettings,
} from '@canopy/protocol/memory-sync';
import { prisma } from '@/lib/prisma';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import type { Prisma } from '../../../generated/client';
import { memorySyncError, memorySyncFailureError } from './errors';
import { memorySyncFailure, type MemorySyncFailure } from './results';
import {
  MEMORY_SCOPE_RECORD_SELECT,
  isMemoryUuid,
  memoryScopeRecord,
  resolveOrCreateMemoryScope,
  type LockedMemoryScope,
} from './scope-store';
import {
  projectMemorySyncMode,
  readMemorySyncSettings,
} from './settings-service';

/*
 * Scope listing, resolution and the per-scope write rules (CAN-5184,
 * contract sections 7.2, 14.4 and 22). A scope belongs to one account: any
 * other account's scope, or an unknown ID, reads as not found, and a scope
 * the account deleted reads as deleted (410) while its tombstone lasts.
 */

export const MEMORY_SCOPE_CONTEXT_SELECT = {
  id: true,
  externalId: true,
  userId: true,
  kind: true,
  projectExternalId: true,
  trackedWorkspaceId: true,
  syncState: true,
  revision: true,
  changeSeq: true,
  feedGeneration: true,
  storedBytes: true,
  trackedWorkspace: { select: { privateMemory: true } },
} satisfies Prisma.MemoryScopeSelect;

export type MemoryScopeContext = Prisma.MemoryScopeGetPayload<{
  select: typeof MEMORY_SCOPE_CONTEXT_SELECT;
}>;

/** Not found, or deleted when the account deleted that scope. */
export async function missingMemoryScopeFailure(
  userId: number,
  scopeId: string,
): Promise<MemorySyncFailure> {
  if (!isMemoryUuid(scopeId))
    return memorySyncFailure('memory_scope_not_found');
  const tombstone = await prisma.memoryScopeTombstone.findFirst({
    where: { userId, scopeExternalId: scopeId },
    select: { id: true },
  });
  return memorySyncFailure(
    tombstone === null ? 'memory_scope_not_found' : 'memory_scope_deleted',
  );
}

/** Upgrades a data-layer `memory_scope_not_found` to deleted when it was. */
export async function withMissingScopeDetail<T extends { readonly ok: true }>(
  userId: number,
  scopeId: string,
  result: T | MemorySyncFailure,
): Promise<T | MemorySyncFailure> {
  if (result.ok || result.code !== 'memory_scope_not_found') return result;
  return missingMemoryScopeFailure(userId, scopeId);
}

/** The account's scope, or the not found or deleted refusal. */
export async function loadMemoryScope(
  userId: number,
  scopeId: string,
): Promise<MemoryScopeContext> {
  const scope = isMemoryUuid(scopeId)
    ? await prisma.memoryScope.findFirst({
        where: { externalId: scopeId, userId },
        select: MEMORY_SCOPE_CONTEXT_SELECT,
      })
    : null;
  if (scope !== null) return scope;
  const missing = await missingMemoryScopeFailure(userId, scopeId);
  throw memorySyncError(missing.code);
}

const MEMORY_SCOPE_WRITE_TARGET_SELECT = {
  kind: true,
  userId: true,
  trackedWorkspaceId: true,
  syncState: true,
  trackedWorkspace: { select: { privateMemory: true } },
} satisfies Prisma.MemoryScopeSelect;

type MemoryScopeWriteTarget = Prisma.MemoryScopeGetPayload<{
  select: typeof MEMORY_SCOPE_WRITE_TARGET_SELECT;
}>;

type MemoryScopeWriteRefusal =
  | 'memory_sync_disabled'
  | 'memory_scope_device_only'
  | 'memory_scope_suspended';

async function memoryScopeWriteRefusal(
  scope: MemoryScopeWriteTarget,
  settings: MemorySyncSettings,
  tx: Prisma.TransactionClient,
): Promise<MemoryScopeWriteRefusal | null> {
  if (!settings.enabled) return 'memory_sync_disabled';
  if (scope.kind === 'USER') {
    if (settings.userScope === 'device_only') return 'memory_scope_device_only';
  } else {
    if (scope.trackedWorkspace?.privateMemory === true) {
      return 'memory_scope_device_only';
    }
    const mode = await projectMemorySyncMode(
      scope.userId,
      scope.trackedWorkspaceId,
      settings,
      tx,
    );
    if (mode === 'device_only') return 'memory_scope_device_only';
  }
  return scope.syncState === 'SUSPENDED' ? 'memory_scope_suspended' : null;
}

/**
 * Refuses writes the account's choices keep on its devices: a user scope in
 * `device_only`, a project whose memory is private to its devices, or a
 * project switched to `device_only`. A suspended scope is refused too.
 */
export async function assertMemoryScopeWritable(
  scope: MemoryScopeContext,
  settings: MemorySyncSettings,
): Promise<void> {
  const refusal = await memoryScopeWriteRefusal(scope, settings, prisma);
  if (refusal !== null) {
    throw memorySyncFailureError(memorySyncFailure(refusal));
  }
}

/**
 * The same rules, read again in a transaction holding the scope lock, so a
 * write that passed the route's check still stops for a scope suspended or
 * kept on devices since. Suspension is set under the scope lock, so that
 * check is exact.
 */
export async function lockedMemoryScopeWriteRefusal(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
): Promise<MemorySyncFailure | null> {
  const target = await tx.memoryScope.findUniqueOrThrow({
    where: { id: scope.id },
    select: MEMORY_SCOPE_WRITE_TARGET_SELECT,
  });
  const refusal = await memoryScopeWriteRefusal(
    target,
    await readMemorySyncSettings(scope.userId, tx),
    tx,
  );
  return refusal === null ? null : memorySyncFailure(refusal);
}

export async function listMemoryScopes(
  userId: number,
): Promise<MemoryScopeRecord[]> {
  const rows = await prisma.memoryScope.findMany({
    where: { userId },
    orderBy: { id: 'asc' },
    take: MEMORY_SYNC_QUOTAS.scopesPerAccount,
    select: MEMORY_SCOPE_RECORD_SELECT,
  });
  return rows.map(memoryScopeRecord);
}

interface ProjectTarget {
  readonly trackedWorkspaceId: number;
  readonly privateMemory: boolean;
}

/**
 * The caller's project, when they may use it: its owner, a grant holder, or
 * the Personal owner. Archived projects keep their memory syncing.
 */
async function projectTarget(
  userId: number,
  projectId: string,
): Promise<ProjectTarget | null> {
  const access = await resolveTrackedWorkspaceAccess(
    { id: userId },
    projectId,
    'READ_ACTIVITY',
  );
  if (!access.ok) return null;
  return {
    trackedWorkspaceId: access.workspace.id,
    privateMemory: access.workspace.privateMemory === true,
  };
}

async function existingScope(
  userId: number,
  scope: MemoryScopeRef,
): Promise<MemoryScopeRecord | null> {
  const row = await prisma.memoryScope.findFirst({
    where:
      scope.kind === 'user'
        ? { userId, kind: 'USER' }
        : { userId, kind: 'PROJECT', projectExternalId: scope.projectId },
    select: MEMORY_SCOPE_RECORD_SELECT,
  });
  return row === null ? null : memoryScopeRecord(row);
}

/**
 * Finds the account's scope, or creates it when asked. An existing scope
 * resolves even after its project went away (it is the account's own
 * memory, kept as an orphan); creating one needs a project the caller may
 * use, sync not kept on devices, and room under the scope quota, which the
 * scope store checks under an account lock.
 */
export async function resolveMemoryScope(input: {
  readonly userId: number;
  readonly scope: MemoryScopeRef;
  readonly create: boolean;
}): Promise<{ readonly scope: MemoryScopeRecord; readonly created: boolean }> {
  const existing = await existingScope(input.userId, input.scope);
  if (existing !== null) return { scope: existing, created: false };
  if (!input.create) throw memorySyncError('memory_scope_not_found');
  const settings = await readMemorySyncSettings(input.userId);
  if (!settings.enabled) throw memorySyncError('memory_sync_disabled');
  let trackedWorkspaceId: number | null = null;
  if (input.scope.kind === 'user') {
    if (settings.userScope === 'device_only') {
      throw memorySyncError('memory_scope_device_only');
    }
  } else {
    const project = await projectTarget(input.userId, input.scope.projectId);
    if (project === null) throw memorySyncError('memory_scope_not_found');
    const mode = await projectMemorySyncMode(
      input.userId,
      project.trackedWorkspaceId,
      settings,
    );
    if (project.privateMemory || mode === 'device_only') {
      throw memorySyncError('memory_scope_device_only');
    }
    trackedWorkspaceId = project.trackedWorkspaceId;
  }
  const resolved = await resolveOrCreateMemoryScope({
    userId: input.userId,
    scope: input.scope,
    create: true,
    trackedWorkspaceId,
  });
  if (!resolved.ok && resolved.code === 'memory_quota_exceeded') {
    throw memorySyncError(resolved.code, {
      message: 'This account has the most memory scopes it can sync.',
    });
  }
  if (!resolved.ok) throw memorySyncError(resolved.code);
  return { scope: resolved.scope, created: resolved.created };
}

/** The project row the caller may use, for a per-project setting. */
export async function memorySettingProject(
  userId: number,
  projectId: string,
): Promise<number> {
  const project = await projectTarget(userId, projectId);
  if (project === null) {
    throw memorySyncError('memory_scope_not_found', {
      message: 'Project not found.',
    });
  }
  return project.trackedWorkspaceId;
}

/** The account's scopes and feed heads, for nudging every device at once. */
export async function memoryScopeHeads(
  userId: number,
  where: Prisma.MemoryScopeWhereInput = {},
): Promise<{ readonly scopeId: string; readonly seq: bigint }[]> {
  const rows = await prisma.memoryScope.findMany({
    where: { userId, ...where },
    select: { externalId: true, changeSeq: true },
    take: MEMORY_SYNC_QUOTAS.scopesPerAccount,
  });
  return rows.map((row) => ({ scopeId: row.externalId, seq: row.changeSeq }));
}
