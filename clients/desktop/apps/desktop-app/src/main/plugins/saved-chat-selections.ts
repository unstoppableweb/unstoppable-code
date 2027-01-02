import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isWorkspaceId } from '@canopy/core-runtime/node/identifiers';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { normalizePluginSelectionTombstones } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  CoreWorkspacePluginSelectionsSchema,
  type CoreChatSelectionChange,
  type CoreWorkspacePluginSelections,
} from '@canopy/protocol/canopy-core';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import {
  assertSavedChatSelectionsReachable,
  rewriteSavedChatSelectionsOnDaemon,
} from '../canopy-runtime/daemon-chat-selection-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  getAppWorkspacesRootDir,
  getChatWorkspaceRootDir,
  getWorkspacesRootDir,
} from '../lib/paths';
import { isErrnoException } from '../lib/type-guards';

export const SAVED_CHATS_INCOMPLETE =
  "Some saved chats still use this item because they couldn't be updated. Try again to finish.";
export const MARKETPLACE_REMOVED_CHATS_INCOMPLETE =
  "The marketplace was removed, but some saved chats still use its plugins because they couldn't be updated. Remove it again to finish.";

async function hasChatFolder(workspaceId: string): Promise<boolean> {
  for (const family of ['chat-storage-manifests', 'chats', 'chat-archives'])
    try {
      await lstat(join(getChatWorkspaceRootDir(workspaceId), family));
      return true;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') return true;
    }
  return false;
}

async function chatOwnerIds(): Promise<string[]> {
  const folders = async (
    root: string,
    kind: 'workspace' | 'bot',
  ): Promise<string[]> => {
    try {
      return (await readdir(root, { withFileTypes: true }))
        .filter(
          (entry) =>
            entry.isDirectory() &&
            isWorkspaceId(entry.name) &&
            classifyChatScopeProject(entry.name) === kind,
        )
        .map((entry) => entry.name);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const owners: string[] = [];
  for (const id of [
    ...(await folders(getWorkspacesRootDir(), 'workspace')),
    ...(await folders(getAppWorkspacesRootDir(), 'bot')),
  ])
    if (await hasChatFolder(id)) owners.push(id);
  return owners;
}

export async function rewriteSavedChatSelections(
  workspaceId: string,
  change: CoreChatSelectionChange,
): Promise<{ changedChats: number; failedScopes: number }> {
  if (!(await hasChatFolder(workspaceId)))
    return { changedChats: 0, failedScopes: 0 };
  const result = await rewriteSavedChatSelectionsOnDaemon(workspaceId, change);
  if (result.failedScopeCount > 0 || result.skippedScopes > 0)
    logMainProcessWarn('[saved-chat-selections] chats were left as they were', {
      workspaceId,
      change: change.kind,
      failedScopeCount: result.failedScopeCount,
      failedScopes: result.failedScopes.slice(0, 20),
      skippedScopes: result.skippedScopes,
    });
  return {
    changedChats: result.changedChats,
    failedScopes: result.failedScopeCount,
  };
}

export function wireSelections(
  value: ChatTabPluginSelections | undefined,
): CoreWorkspacePluginSelections | undefined {
  return value === undefined
    ? undefined
    : CoreWorkspacePluginSelectionsSchema.parse(
        normalizePluginSelections(value),
      );
}

export function wireTombstones(
  value: unknown,
): CoreWorkspacePluginSelections | undefined {
  const tombstones = normalizePluginSelectionTombstones(value);
  return (
    tombstones &&
    CoreWorkspacePluginSelectionsSchema.parse({
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      ...tombstones,
    })
  );
}

export async function assertSavedChatsCanFollow(): Promise<void> {
  if ((await chatOwnerIds()).length === 0) return;
  await assertSavedChatSelectionsReachable();
}

async function rewriteEveryOwner(
  change: CoreChatSelectionChange,
  validateCurrent?: () => Promise<void>,
): Promise<boolean> {
  let complete = true;
  for (const workspaceId of await chatOwnerIds()) {
    await validateCurrent?.();
    try {
      const { failedScopes } = await rewriteSavedChatSelections(
        workspaceId,
        change,
      );
      if (failedScopes > 0) complete = false;
    } catch (error) {
      complete = false;
      logMainProcessWarn('[saved-chat-selections] project chats failed', {
        workspaceId,
        change: change.kind,
        error,
      });
    }
  }
  return complete;
}

function isChatStorageHandedOver(error: unknown): boolean {
  return (
    error instanceof StorageWriteRefusedError &&
    error.namespaceId === 'chat_storage_v2' &&
    error.reason === 'daemon_owned'
  );
}

export async function pruneInstalledItemSelections(
  ref: InstalledItemRef,
  options: {
    readonly validateCurrent?: () => Promise<void>;
    readonly pruneOthers: () => Promise<void>;
  },
): Promise<void> {
  const complete = await rewriteEveryOwner(
    { kind: 'pruneItem', ref },
    options.validateCurrent,
  );
  try {
    await options.pruneOthers();
  } catch (error) {
    if (!isChatStorageHandedOver(error)) throw error;
    logMainProcessWarn(
      '[saved-chat-selections] main left chats to the daemon',
      {
        kind: ref.kind,
      },
    );
  }
  if (!complete) throw new Error(SAVED_CHATS_INCOMPLETE);
}

export async function pruneMarketplaceFromSavedChats(
  marketplaceId: string,
): Promise<void> {
  if (!(await rewriteEveryOwner({ kind: 'pruneMarketplace', marketplaceId })))
    throw new Error(MARKETPLACE_REMOVED_CHATS_INCOMPLETE);
}
