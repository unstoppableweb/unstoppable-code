import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  CloudDelegationStopError,
  createCloudManagedDelegationStore,
  type CloudDelegationChatScope,
  type CoreCoworkInvoker,
} from '@canopy/app-state/core-cowork';
import type { AgentDelegationSnapshot } from '@canopy/protocol/delegation';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { createRelayCoreCoworkInvoker } from '@/cloud-chats/relay-invoker';
import { webCoreLocalId } from '@/lib/chat-authority';
import { webCoreChatId } from '@/stores/chat/web-core';
import { worktreeKey } from '@/stores/chat/utils';
import { useChatStore, type ChatMessage } from '@/stores/chatStore';

export interface CloudDelegationChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type CloudDelegationStopResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

const store = createCloudManagedDelegationStore();

let relayInvoker: CoreCoworkInvoker | null = null;

function invoker(): CoreCoworkInvoker | null {
  if (relayInvoker !== null) return relayInvoker;
  if (typeof window === 'undefined' || !window.canopyCore) return null;
  relayInvoker = createRelayCoreCoworkInvoker(window.canopyCore);
  return relayInvoker;
}

export function cloudDelegationChatScope(
  target: CloudDelegationChatTarget,
): CloudDelegationChatScope | null {
  const workspaceId = webCoreLocalId(target.projectId);
  const worktreeId = webCoreLocalId(target.worktreeId);
  const chatId = webCoreChatId(target.chatId);
  if (workspaceId === null || worktreeId === null || !chatId) return null;
  return { workspaceId, worktreeId, chatId };
}

export function chatsOwnDelegationIds(
  messages: readonly ChatMessage[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages)
    for (const block of message.blocks)
      if (block.type === 'delegated_agent_call') ids.add(block.delegationId);
  return ids;
}

function isChatsOwnDelegate(
  target: CloudDelegationChatTarget,
  delegationId: string,
): boolean {
  const tab = useChatStore.getState().worktreeChats[
    worktreeKey({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    })
  ]?.tabs.find((entry) => entry.id === target.chatId);
  return (
    tab !== undefined && chatsOwnDelegationIds(tab.messages).has(delegationId)
  );
}

const NOT_THIS_CHATS_DELEGATE = "That helper agent isn't part of this chat.";
const NOT_A_CLOUD_CHAT = "This chat's helper agents can't be stopped here.";

export async function stopCloudDelegation(
  target: CloudDelegationChatTarget,
  delegationId: string,
): Promise<CloudDelegationStopResult> {
  const scope = cloudDelegationChatScope(target);
  const relay = invoker();
  if (scope === null || relay === null)
    return { ok: false, error: NOT_A_CLOUD_CHAT };
  if (!isChatsOwnDelegate(target, delegationId))
    return { ok: false, error: NOT_THIS_CHATS_DELEGATE };
  try {
    await store.stop(relay, scope, delegationId);
    return { ok: true };
  } catch (error: unknown) {
    if (error instanceof CloudDelegationStopError)
      return { ok: false, error: error.message };
    reportClientAppError(error);
    return { ok: false, error: '' };
  }
}

export async function stopAllCloudDelegations(
  target: CloudDelegationChatTarget,
): Promise<CloudDelegationStopResult> {
  const scope = cloudDelegationChatScope(target);
  const relay = invoker();
  if (scope === null || relay === null)
    return { ok: false, error: NOT_A_CLOUD_CHAT };
  try {
    await store.stopAll(relay, scope);
    return { ok: true };
  } catch (error: unknown) {
    if (error instanceof CloudDelegationStopError)
      return { ok: false, error: error.message };
    reportClientAppError(error);
    return { ok: false, error: '' };
  }
}

export function heldCloudDelegationSnapshots(
  target: CloudDelegationChatTarget,
): ReadonlyMap<string, AgentDelegationSnapshot> | null {
  const scope = cloudDelegationChatScope(target);
  return scope === null ? null : store.view(scope).snapshots;
}

export function subscribeHeldCloudDelegations(
  listener: () => void,
): () => void {
  return store.subscribe(listener);
}

export interface CloudDelegationLiveState {
  readonly snapshots: ReadonlyMap<string, AgentDelegationSnapshot>;
  readonly epochs: ReadonlyMap<string, number>;
}

const NO_LIVE_STATE: CloudDelegationLiveState = {
  snapshots: new Map(),
  epochs: new Map(),
};

export function useCloudDelegationLiveState(
  target: CloudDelegationChatTarget | null,
  delegationIds: readonly string[],
  options: {
    readonly parentActive: boolean;
    readonly changeKey: string;
  },
): CloudDelegationLiveState | null {
  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const chatId = target?.chatId;
  const scope = useMemo(
    () =>
      projectId === undefined ||
      worktreeId === undefined ||
      chatId === undefined
        ? null
        : cloudDelegationChatScope({ projectId, worktreeId, chatId }),
    [chatId, projectId, worktreeId],
  );
  useEffect(() => {
    const relay = invoker();
    if (scope === null || relay === null) return undefined;
    return store.watch(relay, scope);
  }, [scope]);
  useEffect(() => {
    if (scope !== null) store.refresh(scope);
  }, [options.changeKey, scope]);
  const { parentActive } = options;
  useEffect(() => {
    if (scope === null || !parentActive) return undefined;
    return store.holdActive(scope);
  }, [parentActive, scope]);
  const idsKey = delegationIds.join('\n');
  useEffect(() => {
    if (scope !== null) store.track(scope, idsKey ? idsKey.split('\n') : []);
  }, [idsKey, scope]);
  const view = useSyncExternalStore(store.subscribe, () =>
    scope === null ? null : store.view(scope),
  );
  const snapshots = view?.snapshots;
  const epochs = view?.epochs;
  return useMemo(
    () =>
      scope === null
        ? null
        : snapshots === undefined || epochs === undefined
          ? NO_LIVE_STATE
          : { snapshots, epochs },
    [epochs, scope, snapshots],
  );
}
