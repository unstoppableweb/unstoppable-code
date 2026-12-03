'use client';

/**
 * A cloud chat's delegates for its cards, background tray and Subagents
 * panel (CAN-6303): their current snapshots and Stop / Stop all, over the
 * web core connection. Like the cloud task stops (`use-cloud-task-stops`),
 * the web host calls its web core operations from here; shared components
 * see only the capabilities and `ManagedDelegationLiveContext`. A Portal (paired desktop) chat, a chat the web core
 * doesn't serve, and a target without `delegationStop` get nothing, so their
 * cards render what their transcript says.
 */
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
  /** For `ManagedDelegationLiveContext`; null when nothing is served. */
  readonly live: ManagedDelegationLiveState | null;
  readonly snapshots: ReadonlyMap<string, AgentDelegationSnapshot>;
  /** Per delegate, bumps when its lifecycle changes (child pages). */
  readonly epochOf: (delegationId: string) => number;
  /**
   * Whether the delegate's current state is known: a read settled it, or
   * nothing is served, so its transcript card is all there is. Until then
   * its card holds the state it was started in (CAN-6789).
   */
  readonly isSettled: (delegationId: string) => boolean;
  /**
   * Adds delegates a view shows, so each is read on its own once it closes
   * (the list returns open delegations only); no-op when nothing is served.
   */
  readonly track: (delegationIds: readonly string[]) => void;
  /** Present only while the chat's delegates can be stopped. */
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

/**
 * Watches the chat's delegates while mounted and `enabled`. `changeKey`
 * changes when the view saw something that may have moved them (a new card,
 * a turn), which reads them again at once.
 */
export function useCloudManagedDelegations(input: {
  readonly chatId: string | undefined;
  readonly enabled: boolean;
  /** The delegates the view's cards name (`managedDelegationIdsKey`). */
  readonly delegationIdsKey?: string;
  readonly changeKey?: string;
  /**
   * The parent's turn is running: its agent may start a new run on a
   * settled delegate, so the chat is read while it does.
   */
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
  // Delegates are their owner's: a shared chat's recipient reads none.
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
