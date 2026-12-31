import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';

type Scope = Parameters<ChatStateV2Repository['getState']>[0];

const NO_CHATS: ReadonlySet<string> = new Set();
const fences = new WeakMap<
  ChatStateV2Repository,
  (scope: Scope) => ReadonlySet<string>
>();

const cutOffLaunches = new WeakMap<
  ChatStateV2Repository,
  (scope: Scope) => Promise<readonly string[]>
>();

export function registerChatRecoveryFences(
  repository: ChatStateV2Repository,
  fencedChats: (scope: Scope) => ReadonlySet<string>,
  cutOffLaunchChats: (scope: Scope) => Promise<readonly string[]>,
): void {
  fences.set(repository, fencedChats);
  cutOffLaunches.set(repository, cutOffLaunchChats);
}

export async function cutOffLaunchChatsOf(
  repository: ChatStateV2Repository,
  scope: Scope,
): Promise<readonly string[]> {
  return (await cutOffLaunches.get(repository)?.(scope)) ?? [];
}

export function fencedChatsOf(
  repository: ChatStateV2Repository,
  scope: Scope,
): ReadonlySet<string> {
  return fences.get(repository)?.(scope) ?? NO_CHATS;
}

export function chatRecoveryPendingError(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'An interrupted turn in this chat could not be settled yet.',
      retry: { kind: 'same_request' },
    },
    cause,
  );
}
