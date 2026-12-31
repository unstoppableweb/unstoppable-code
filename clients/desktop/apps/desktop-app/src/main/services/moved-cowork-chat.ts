import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  STALE_HARNESS,
  type OfferedMove,
} from '../canopy-runtime/chat-send-route-facts';
import { isChatTabFieldRead } from '../canopy-runtime/daemon-chat-tab-fields';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';

export const harnessOf = (
  request: ChatSendMessageRequest,
): string | undefined =>
  request.executionHarness ??
  (request.model
    ? resolveFreshPinHarness(request.model, { intent: 'turn-routing' })
    : undefined) ??
  request.providerType;

type NativeAgent = 'claude' | 'codex';
const isNative = (agent: string | undefined): agent is NativeAgent =>
  agent === 'claude' || agent === 'codex';

async function storedSessionOf(
  send: ChatSendMessageRequest,
): Promise<string | undefined | null> {
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(send);
  return read.status === 'read' &&
    read.answered.includes('sdkSessionId') &&
    !read.unreadable.includes('sdkSessionId')
    ? read.stored.sdkSessionId
    : null;
}

export async function onChatsAgent(
  send: ChatSendMessageRequest,
): Promise<ChatSendMessageRequest> {
  const { projectId, worktreeId, chatId, providerType, model } = send;
  if (send.executionHarnessChoice) return send;
  const { readSessionChatScope } = await import('./session-chat-scope-reads');
  const tab = await readSessionChatScope(projectId, worktreeId).then(
    ({ tabsFile }) => tabsFile.tabs.find(({ id }) => id === chatId),
    () => undefined,
  );
  const agent = tab?.providerType;
  if (
    !tab ||
    tab.model ||
    !isNative(agent) ||
    !isChatTabFieldRead(tab, 'executionHarness')
  )
    return send;
  const { executionHarness: stored } = tab;
  const left =
    agent === 'codex' && stored === 'claude' ? ('claude' as const) : undefined;
  const renamed = isNative(providerType) && providerType !== agent;
  if (
    (stored !== undefined && stored !== agent && !left) ||
    (!left && !renamed) ||
    (model && harnessOf({ ...send, executionHarness: undefined }) !== agent)
  )
    return send;
  const sdkSessionId = await storedSessionOf(send);
  if (sdkSessionId === null) return send;
  const moved: ChatSendMessageRequest & OfferedMove = {
    ...send,
    providerType: agent,
    ...(left && { [STALE_HARNESS]: left }),
  };
  delete moved.executionHarness;
  if (renamed) {
    delete moved.codexReconstructionSeedId;
    delete moved.globalInstructionsSnapshot;
    delete moved.claudeForkSession;
    delete moved.claudeForkResumeAt;
    delete moved.claudeForkToolResults;
    delete moved.sdkSessionId;
    if (sdkSessionId !== undefined && !send.startFreshSession)
      moved.sdkSessionId = sdkSessionId;
  }
  return moved;
}
