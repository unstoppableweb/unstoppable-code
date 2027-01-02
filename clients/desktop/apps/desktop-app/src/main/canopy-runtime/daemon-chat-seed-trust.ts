import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { DaemonRoutedLifecycle } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import {
  isCoreChatHookSeedTranscript,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { isMainFeatureChatCaller } from './daemon-routable-caller';

export const HOOK_CHAT_FEATURE = 'hook-chat';

export function assertHookSeedCaller(
  routed: DaemonRoutedLifecycle,
  caller: CanopyCallerDescriptor | undefined,
): void {
  if (routed.operation !== 'core.chat.create') return;
  const { action } = routed.params;
  if (action.type !== 'chat.create_tab') return;
  const seed: unknown = action.seedTab;
  if (
    typeof seed !== 'object' ||
    seed === null ||
    !('messages' in seed) ||
    !isCoreChatHookSeedTranscript(seed.messages) ||
    isMainFeatureChatCaller(caller, HOOK_CHAT_FEATURE)
  )
    return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Only a hook can start a chat as a hook.',
    details: { reason: 'hook_seed_untrusted', operation: 'core.chat.create' },
    retry: { kind: 'never' },
  });
}
