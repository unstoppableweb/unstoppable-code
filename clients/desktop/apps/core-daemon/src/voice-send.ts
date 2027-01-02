import { randomUUID } from 'node:crypto';
import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import {
  VoiceChatUnavailableError,
  VoiceMessageHeldError,
  VoiceMessageUnsureError,
  type VoiceHandoffSendState,
} from '@canopy/core-runtime/voice';
import {
  chatTurnLaunchRevisionOf,
  CoreChatMessageSendParamsSchema,
  CoreChatMessageSendResultSchema,
  CoreChatTurnLaunchIntentSchema,
  CoreChatTurnLaunchResultSchema,
  type VoiceBridgeIdentity,
  type VoiceChatTarget,
  type VoiceSenderLogin,
} from '@canopy/protocol/canopy-core';
import type { PersistedChatTab } from './voice-chat-reads';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import {
  ChatTurnWaitsForMainError,
  loginRefusalShown,
} from './chat-turn-launch';

import type { RemotePairingDecision } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';

export interface VoiceSendGuard {
  readonly checkPairing: () => Promise<RemotePairingDecision>;
  readonly remote: boolean;
  readonly bridge: VoiceBridgeIdentity | undefined;
  readonly login: VoiceSenderLogin | undefined;
  readonly quick: boolean;
  authorize(): Promise<{ senderLabel?: string }>;
}

interface SavingVoiceSend extends VoiceSendGuard {
  savedForMain(): void;
}

const guards = new WeakMap<CanopyHandlerContext, SavingVoiceSend>();
export function voiceSendGuard(
  context: CanopyHandlerContext,
): SavingVoiceSend | undefined {
  return guards.get(context);
}

export interface VoiceSendPorts {
  admitParkedPhone?: (
    target: VoiceChatTarget,
    rowId: string,
    messageId: string,
    check: () => Promise<RemotePairingDecision>,
  ) => Promise<void>;
  onError: (error: unknown, context: string) => void;
  messageState: (
    target: VoiceChatTarget,
    messageId: string,
  ) => Promise<VoiceHandoffSendState>;
  messaging: RuntimeModule;
  launch: RuntimeModule;
  fileRoots?: DaemonChatFileRoots;
  approvalRevision?: (target: VoiceChatTarget) => number | null;
}

export async function sendVoiceHandoff(
  ports: VoiceSendPorts,
  target: VoiceChatTarget,
  tab: PersistedChatTab,
  message: { messageId: string; text: string },
  caller: CanopyHandlerContext['caller'],
  guard: VoiceSendGuard,
): Promise<void> {
  const send = ports.messaging.handlers.instructions['core.chat.message.send'];
  const launch = ports.launch.handlers.instructions['core.chat.turn.launch'];
  const cwdRootId = await ports.fileRoots?.voiceRoot?.(
    target,
    tab.selectedRepoId,
  );
  const policyRevision = ports.approvalRevision?.(target);
  if (!send || !launch || !cwdRootId || policyRevision == null)
    throw new VoiceChatUnavailableError();
  const scope = {
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
  };
  const intent = CoreChatTurnLaunchIntentSchema.parse({
    cwdRootId,
    inputMode: 'voice',
    model: {
      selectedModelId: tab.model ?? null,
      thinkingLevel:
        guard.quick && tab.modelConfig?.thinkingLevel === 'persistent'
          ? 'low'
          : (tab.modelConfig?.thinkingLevel ?? null),
      speed: tab.modelConfig?.speed ?? null,
      contextWindow: tab.modelConfig?.contextWindow ?? null,
    },
    approval: { mode: 'ask', policyRevision },
    mode: { planMode: null, codexProposalMode: null },
    capabilities: { deferredToolsAllowed: tab.deferredToolsAllowed !== false },
    resume: true,
    reseed: true,
    billing: { from: 'no_composer', sender: 'voice' },
    ...guard.login,
  });
  const { chatId } = target;
  const { messageId, text } = message;
  const commandId = 'voice-send-' + messageId;
  const context: CanopyHandlerContext = {
    caller,
    requestId: randomUUID(),
    signal: new AbortController().signal,
    metadata: { idempotencyKey: commandId },
  };
  const saved = { forMain: false };
  guards.set(context, {
    ...guard,
    savedForMain: () => {
      saved.forMain = true;
    },
  });
  const stateNow = (): Promise<VoiceHandoffSendState> =>
    ports
      .messageState(target, messageId)
      .catch((error: unknown): VoiceHandoffSendState => {
        ports.onError(error, 'voice:send-state');
        return 'unknown';
      });
  const settle = (state: VoiceHandoffSendState, failure: unknown): void => {
    if (state === 'goes_on') return;
    if (state === 'held') throw new VoiceMessageHeldError();
    if (state === 'unknown') throw new VoiceMessageUnsureError();
    throw failure;
  };
  const unlessItGoesOn = async (failure: unknown): Promise<void> => {
    settle(await stateNow(), failure);
  };
  const params = CoreChatMessageSendParamsSchema.parse({
    scope,
    chatId,
    commandId,
    messageId,
    text,
    launchIntent: intent,
    _meta: context.metadata,
  });
  let sent: ReturnType<typeof CoreChatMessageSendResultSchema.parse>;
  try {
    sent = CoreChatMessageSendResultSchema.parse(await send(params, context));
  } catch (error) {
    return unlessItGoesOn(error);
  }
  if (saved.forMain) return;
  if (
    (sent.outcome !== 'applied' && sent.outcome !== 'already_applied') ||
    !sent.launchReceipt ||
    sent.messageId !== messageId
  )
    return unlessItGoesOn(new VoiceChatUnavailableError());
  if (sent.outcome === 'already_applied') {
    const state = await stateNow();
    if (state !== 'not_running') {
      settle(state, new VoiceChatUnavailableError());
      return;
    }
  }
  try {
    await guard.authorize();
  } catch (error) {
    return unlessItGoesOn(error);
  }
  const launchRequestId = randomUUID();
  const metadata = { idempotencyKey: launchRequestId };
  let result: ReturnType<typeof CoreChatTurnLaunchResultSchema.parse>;
  try {
    const launched = await launch(
      {
        scope,
        chatId,
        messageId,
        receipt: sent.launchReceipt,
        launchRequestId,
        intent,
        revision: chatTurnLaunchRevisionOf(intent),
        _meta: metadata,
      },
      { ...context, requestId: launchRequestId, metadata },
    );
    result = CoreChatTurnLaunchResultSchema.parse(launched);
  } catch (error) {
    if (error instanceof ChatTurnWaitsForMainError) return;
    if (sent.queued && loginRefusalShown(error)) return;
    return unlessItGoesOn(error);
  }
  if (guard.remote && result.disposition === 'parked') {
    if (sent.outcome !== 'applied')
      return unlessItGoesOn(new VoiceChatUnavailableError());
    try {
      await ports.admitParkedPhone?.(
        target,
        result.queueEntryId,
        messageId,
        guard.checkPairing,
      );
    } catch (error) {
      return unlessItGoesOn(error);
    }
  }
  if (
    result.disposition === 'rejected' ||
    result.disposition === 'stopped' ||
    result.disposition === 'accept_failed'
  )
    return unlessItGoesOn(new VoiceChatUnavailableError());
}
