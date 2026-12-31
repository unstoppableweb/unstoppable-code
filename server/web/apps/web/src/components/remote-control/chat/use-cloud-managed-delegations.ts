'use client';

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from 'react';
import type { ManagedDelegationLiveState } from '@canopy/ui-app';
import type { AgentDelegationSnapshot } from '@canopy/protocol/delegation';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  cloudManagedDelegationStore,
  type CloudDelegationChatScope,
} from '@/lib/cloud-client/managed-delegations/cloud-managed-delegations';

const NO_SNAPSHOTS: ReadonlyMap<string, AgentDelegationSnapshot> = new Map();

export interface CloudManagedDelegations {
  readonly live: ManagedDelegationLiveState | null;
  readonly snapshots: ReadonlyMap<string, AgentDelegationSnapshot>;
  readonly epochOf: (delegationId: string) => number;
  readonly isSettled: (delegationId: string) => boolean;
  readonly track: (delegationIds: readonly string[]) => void;
  readonly stop?: (delegationId: string) => Promise<boolean>;
  readonly stopAll?: () => Promise<boolean>;
}

const NONE: CloudManagedDelegations = {
  live: null,
  snapshots: NO_SNAPSHOTS,
  epochOf: () => 0,
  isSettled: () => true,
  track: () => undefined,
};

export function useCloudManagedDelegations(input: {
  readonly chatId: string | undefined;
  readonly enabled: boolean;
  readonly delegationIdsKey?: string;
  readonly changeKey?: string;
  readonly parentActive?: boolean;
}): CloudManagedDelegations {
  const chats = useContext(WebCoreCloudChatsContext);
  const connection = chats?.connection ?? null;
  const listed =
    input.enabled &&
    input.chatId !== undefined &&
    isCloudLocalId(input.chatId) &&
    chats !== null
      ? chats.scopeFor(input.chatId)
      : null;
  const chatScope = listed?.recipient === true ? null : listed;
  const workspaceId = chatScope?.workspaceId;
  const worktreeId = chatScope?.worktreeId;
  const chatExternalId =
    chatScope === null || input.chatId === undefined
      ? undefined
      : cloudExternalIdOf(input.chatId);
  const scope = useMemo<CloudDelegationChatScope | null>(
    () =>
      workspaceId === undefined ||
      worktreeId === undefined ||
      chatExternalId === undefined
        ? null
        : { workspaceId, worktreeId, chatId: chatExternalId },
    [workspaceId, worktreeId, chatExternalId],
  );

  useEffect(() => {
    if (connection === null || scope === null) return;
    return cloudManagedDelegationStore.watch(connection, scope);
  }, [connection, scope]);
  useEffect(() => {
    if (scope !== null) cloudManagedDelegationStore.refresh(scope);
  }, [scope, input.changeKey]);
  const parentActive = input.parentActive === true;
  useEffect(() => {
    if (scope === null || !parentActive) return;
    return cloudManagedDelegationStore.holdActive(scope);
  }, [scope, parentActive, connection]);
  const idsKey = input.delegationIdsKey ?? '';
  useEffect(() => {
    if (scope === null || idsKey === '') return;
    cloudManagedDelegationStore.track(scope, idsKey.split('\n'));
  }, [scope, idsKey, connection]);

  const view = useSyncExternalStore(
    cloudManagedDelegationStore.subscribe,
    () => (scope === null ? null : cloudManagedDelegationStore.view(scope)),
    () => null,
  );
  const snapshots = view?.snapshots ?? NO_SNAPSHOTS;
  const served = view !== null && view.unavailable !== true;

  const stop = useCallback(
    async (delegationId: string): Promise<boolean> => {
      if (connection === null || scope === null) return false;
      try {
        await cloudManagedDelegationStore.stop(connection, scope, delegationId);
        return true;
      } catch {
        return false;
      }
    },
    [connection, scope],
  );
  const stopAll = useCallback(async (): Promise<boolean> => {
    if (connection === null || scope === null) return false;
    try {
      await cloudManagedDelegationStore.stopAll(connection, scope);
      return true;
    } catch {
      return false;
    }
  }, [connection, scope]);

  const epochs = view?.epochs;
  const epochOf = useCallback(
    (delegationId: string): number => epochs?.get(delegationId) ?? 0,
    [epochs],
  );
  const settled = view?.settled;
  const isSettled = useCallback(
    (delegationId: string): boolean => settled?.has(delegationId) === true,
    [settled],
  );
  const track = useCallback(
    (delegationIds: readonly string[]): void => {
      if (scope !== null && delegationIds.length > 0)
        cloudManagedDelegationStore.track(scope, delegationIds);
    },
    [scope],
  );

  return useMemo((): CloudManagedDelegations => {
    if (scope === null || !served) return { ...NONE, track };
    return {
      live: { snapshot: (id) => snapshots.get(id), stop, epoch: epochOf },
      snapshots,
      epochOf,
      isSettled,
      track,
      stop,
      stopAll,
    };
  }, [scope, served, snapshots, epochOf, isSettled, track, stop, stopAll]);
}
