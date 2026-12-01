import {
  MEMORY_SYNC_LIMITS,
  MEMORY_SYNC_QUOTAS,
  type MemoryAccountPolicy,
  type MemoryProjectSettingList,
  type MemorySyncSettings,
} from '@canopy/protocol/memory-sync';
import type { z } from 'zod';
import type { MemorySyncSettingsUpdateRequestSchema } from '@canopy/protocol/memory-sync';
import { prisma } from '@/lib/prisma';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';
import type {
  MemorySyncMode as DbMemorySyncMode,
  Prisma,
} from '../../../generated/client';
import { memorySyncError } from './errors';

/*
 * Account settings and the D17 policy (CAN-5184, contract sections 7.2,
 * 10.4 and 17). A missing settings row reads as the defaults: sync off, both
 * scope modes `sync`, server consolidation allowed. Updates compare and set
 * on `revision`. The policy lists the organizations, among the caller's own
 * memberships, whose `personalMemoryOriginSync` is BLOCKED: a device holds
 * back user-scope notes saved in their projects, and the server refuses them.
 */

type SettingsUpdate = z.output<typeof MemorySyncSettingsUpdateRequestSchema>;

const SETTINGS_SELECT = {
  revision: true,
  enabled: true,
  enabledAt: true,
  userScopeMode: true,
  defaultProjectScopeMode: true,
  serverConsolidation: true,
} satisfies Prisma.MemorySyncSettingsSelect;

type SettingsRow = Prisma.MemorySyncSettingsGetPayload<{
  select: typeof SETTINGS_SELECT;
}>;

const WIRE_MODE: Readonly<Record<DbMemorySyncMode, 'sync' | 'device_only'>> = {
  SYNC: 'sync',
  DEVICE_ONLY: 'device_only',
};

const DB_MODE: Readonly<Record<'sync' | 'device_only', DbMemorySyncMode>> = {
  sync: 'SYNC',
  device_only: 'DEVICE_ONLY',
};

export const DEFAULT_MEMORY_SYNC_SETTINGS: MemorySyncSettings = {
  revision: 1,
  enabled: false,
  enabledAt: null,
  userScope: 'sync',
  defaultProjectScope: 'sync',
  serverConsolidation: 'allowed',
};

function wireSettings(row: SettingsRow): MemorySyncSettings {
  return {
    revision: row.revision,
    enabled: row.enabled,
    enabledAt: row.enabledAt?.toISOString() ?? null,
    userScope: WIRE_MODE[row.userScopeMode],
    defaultProjectScope: WIRE_MODE[row.defaultProjectScopeMode],
    serverConsolidation:
      row.serverConsolidation === 'ALLOWED' ? 'allowed' : 'disallowed',
  };
}

export async function readMemorySyncSettings(
  userId: number,
  tx: Prisma.TransactionClient = prisma,
): Promise<MemorySyncSettings> {
  const row = await tx.memorySyncSettings.findUnique({
    where: { userId },
    select: SETTINGS_SELECT,
  });
  return row === null ? DEFAULT_MEMORY_SYNC_SETTINGS : wireSettings(row);
}

interface SettingsColumns {
  readonly enabled?: boolean;
  readonly enabledAt?: Date | null;
  readonly userScopeMode?: DbMemorySyncMode;
  readonly defaultProjectScopeMode?: DbMemorySyncMode;
  readonly serverConsolidation?: 'ALLOWED' | 'DISALLOWED';
}

function changedColumns(
  update: SettingsUpdate,
  current: MemorySyncSettings,
  now: Date,
): SettingsColumns {
  return {
    ...(update.enabled === undefined
      ? {}
      : {
          enabled: update.enabled,
          enabledAt: update.enabled
            ? current.enabled && current.enabledAt !== null
              ? new Date(current.enabledAt)
              : now
            : null,
        }),
    ...(update.userScope === undefined
      ? {}
      : { userScopeMode: DB_MODE[update.userScope] }),
    ...(update.defaultProjectScope === undefined
      ? {}
      : { defaultProjectScopeMode: DB_MODE[update.defaultProjectScope] }),
    ...(update.serverConsolidation === undefined
      ? {}
      : {
          serverConsolidation:
            update.serverConsolidation === 'allowed' ? 'ALLOWED' : 'DISALLOWED',
        }),
  };
}

/**
 * Applies a settings change made against `update.revision`. A stale revision
 * answers `memory_settings_conflict`; turning sync off keeps cloud data.
 */
export async function updateMemorySyncSettings(
  userId: number,
  update: SettingsUpdate,
  now: Date = new Date(),
): Promise<MemorySyncSettings> {
  const current = await readMemorySyncSettings(userId);
  if (current.revision !== update.revision) {
    throw memorySyncError('memory_settings_conflict');
  }
  const columns = changedColumns(update, current, now);
  const exists = await prisma.memorySyncSettings.count({ where: { userId } });
  if (exists === 0) {
    try {
      const created = await prisma.memorySyncSettings.create({
        data: { userId, ...columns, revision: update.revision + 1 },
        select: SETTINGS_SELECT,
      });
      return wireSettings(created);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw memorySyncError('memory_settings_conflict');
      }
      throw error;
    }
  }
  const { count } = await prisma.memorySyncSettings.updateMany({
    where: { userId, revision: update.revision },
    data: { ...columns, revision: { increment: 1 } },
  });
  if (count === 0) throw memorySyncError('memory_settings_conflict');
  return readMemorySyncSettings(userId);
}

/** The organizations among the caller's memberships that block D17 sync. */
export async function blockedOriginOrganizationIds(
  organizationIds: readonly number[],
  tx: Prisma.TransactionClient = prisma,
): Promise<string[]> {
  if (organizationIds.length === 0) return [];
  const blocked = await tx.organizationConfig.findMany({
    where: {
      organizationId: { in: [...organizationIds] },
      personalMemoryOriginSync: 'BLOCKED',
      organization: { deletedAt: null },
    },
    orderBy: { organizationId: 'asc' },
    take: MEMORY_SYNC_LIMITS.blockedOrganizationsMax,
    select: { organization: { select: { externalId: true } } },
  });
  return blocked.map((row) => row.organization.externalId);
}

/**
 * Whether a note saved in this organization's projects is blocked from
 * syncing. The organization's own policy decides, whether or not the caller
 * is still a member, so a note saved before leaving stays local.
 */
export async function isMemoryOriginBlocked(
  organizationExternalId: string | null,
  tx: Prisma.TransactionClient = prisma,
): Promise<boolean> {
  if (organizationExternalId === null) return false;
  const blocked = await tx.organizationConfig.count({
    where: {
      personalMemoryOriginSync: 'BLOCKED',
      organization: { externalId: organizationExternalId },
    },
  });
  return blocked > 0;
}

/**
 * The account's memory policy. The routes that serve it answer only inside
 * the rollout, which also lets the Cloud consolidate the account's scopes.
 */
export async function memoryAccountPolicy(input: {
  readonly organizationIds: readonly number[];
}): Promise<MemoryAccountPolicy> {
  return {
    blockedOriginOrganizationIds: await blockedOriginOrganizationIds(
      input.organizationIds,
    ),
    serverConsolidationAvailable: true,
  };
}

/** A project's memory mode: the user's choice for it, else their default. */
export async function projectMemorySyncMode(
  userId: number,
  trackedWorkspaceId: number | null,
  settings: Pick<MemorySyncSettings, 'defaultProjectScope'>,
  tx: Prisma.TransactionClient = prisma,
): Promise<'sync' | 'device_only'> {
  if (trackedWorkspaceId === null) return settings.defaultProjectScope;
  const preference = await tx.memorySyncProjectPreference.findUnique({
    where: { userId_trackedWorkspaceId: { userId, trackedWorkspaceId } },
    select: { mode: true },
  });
  return preference === null
    ? settings.defaultProjectScope
    : WIRE_MODE[preference.mode];
}

export async function setProjectMemorySyncMode(input: {
  readonly userId: number;
  readonly trackedWorkspaceId: number;
  readonly mode: 'sync' | 'device_only';
}): Promise<void> {
  const mode = DB_MODE[input.mode];
  await prisma.$transaction(async (tx) => {
    // Serialize an explicit project choice (including the first preference)
    // with cloud exposure. No scope is acquired after this settings lock.
    await tx.memorySyncSettings.createMany({
      data: { userId: input.userId },
      skipDuplicates: true,
    });
    await tx.$queryRaw`SELECT id FROM memory_sync_settings WHERE user_id = ${input.userId} FOR UPDATE`;
    const where = {
      userId_trackedWorkspaceId: {
        userId: input.userId,
        trackedWorkspaceId: input.trackedWorkspaceId,
      },
    };
    const previous = await tx.memorySyncProjectPreference.findUnique({
      where,
      select: { mode: true },
    });
    if (previous?.mode === mode) return;
    await tx.memorySyncProjectPreference.upsert({
      where,
      create: {
        userId: input.userId,
        trackedWorkspaceId: input.trackedWorkspaceId,
        mode,
      },
      update: { mode },
    });
    await tx.memorySyncSettings.update({
      where: { userId: input.userId },
      data: { revision: { increment: 1 } },
    });
  });
}

/**
 * Every project the account chose a mode for, as its devices read it to
 * honor "keep memory on this device" (design §22). Only the account's own
 * choices are listed; a project without one follows `defaultProjectScope`.
 */
export async function listProjectMemorySyncModes(
  userId: number,
): Promise<MemoryProjectSettingList['projects']> {
  const rows = await prisma.memorySyncProjectPreference.findMany({
    where: { userId },
    orderBy: { id: 'asc' },
    take: MEMORY_SYNC_QUOTAS.scopesPerAccount,
    select: { mode: true, trackedWorkspace: { select: { externalId: true } } },
  });
  return rows.map((row) => ({
    projectId: row.trackedWorkspace.externalId.toLowerCase(),
    mode: WIRE_MODE[row.mode],
  }));
}
