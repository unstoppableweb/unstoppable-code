import { botModeHarnessRefusal } from './bot-mode-gate';
import {
  modelRefusal,
  onSavedHarness,
} from '../services/main-hosted-send-checks';
import {
  APP_ADVISOR_WORKTREE_ID,
  type ChatSendMessageRequest,
  type ChatSendMessageDisposition,
} from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { validateId } from '../lib/validation';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import {
  UNRUN_MESSAGE,
  unrunMessageRefusal,
} from '../lib/unrun-message-refusal';
import { SLACK_AMBIENT_UNAVAILABLE_REFUSAL } from '@canopy/protocol/remote-control/channels';
import {
  isSlackAmbientMessageId,
  recordOrchestratorTurn,
} from './ambient-turn-policy';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { assertBotTurnHomeAvailable } from '../bots/bot-home';
import {
  daemonBotTurnSelection,
  type DaemonBotTurnSend,
} from './daemon-bot-turn';
import { assertBotChatScope } from '../bots/bot-chat-scope';
import {
  askedOfDaemon,
  assertHostedBotSend,
  sendHostedBotToDaemon,
  refuseHostedBotFollowUp,
} from './hosted-bot-turn';
import type { VoiceBridgeIdentity } from '@canopy/protocol/canopy-core';
import {
  type AuthorizedChatDispatch,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';

export async function dispatchAppAdvisorChatMessage(
  request: ChatSendMessageRequest,
  options: {
    onTurnAccepted?: () => void;
    authorization?: AuthorizedChatDispatch;
    canCommit?: ChatPairingCheck;
    remoteBridge?: VoiceBridgeIdentity;
    daemon?: DaemonBotTurnSend;
  },
): Promise<ChatSendMessageDisposition> {
  if (!isBotProjectId(request.projectId)) {
    throw new Error('App Advisor chat must use a Bot project id.');
  }
  await assertBotTurnHomeAvailable(request.projectId);
  if (request.worktreeId === APP_ADVISOR_WORKTREE_ID) {
    throw new Error('App Advisor legacy global chats are read-only.');
  }

  validateId(request.worktreeId, 'worktreeId');
  validateId(request.chatId, 'chatId');
  validateId(request.userMessageId, 'userMessageId');
  if (request.contextProjectId !== undefined) {
    validateId(request.contextProjectId, 'contextProjectId');
    if (isBotProjectId(request.contextProjectId))
      throw new Error(
        'A message project context must be a project, not a Bot.',
      );
  }

  await assertBotChatScope(request, 'send');
  assertHostedBotSend(request, options.canCommit, options.remoteBridge);
  refuseHostedBotFollowUp(request);
  request = await onSavedHarness(request);
  const mismatch = modelRefusal(request, undefined);
  if (mismatch) throw mismatch;
  const selection =
    askedOfDaemon(request) ?? (await daemonBotTurnSelection(request));
  if (selection) {
    recordOrchestratorTurn(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      request.userMessageId,
      { resumes: request.autoResume !== undefined },
    );
    const { executionHarness } = selection;
    if (
      isSlackAmbientMessageId(request.userMessageId) &&
      executionHarness !== 'claude'
    )
      throw new Error(SLACK_AMBIENT_UNAVAILABLE_REFUSAL);
    const refusal = await botModeHarnessRefusal(request, executionHarness, {
      chatTurn: true,
    });
    if (refusal !== null)
      throw options.daemon?.localComposer
        ? new CanopyOperationError({
            kind: 'failed_precondition',
            message: refusal,
            retry: { kind: 'never' },
          })
        : new Error(refusal);
    return sendHostedBotToDaemon(request, selection, options.daemon ?? {}, {
      canCommit: options.canCommit,
      remoteBridge: options.remoteBridge,
      beforeCommit: () => {
        options.authorization?.beforeCommit?.();
      },
      onTurnAccepted: options.onTurnAccepted,
    });
  }
  throw options.daemon?.localComposer
    ? new MessageRefusedBeforeSaveError(UNRUN_MESSAGE)
    : unrunMessageRefusal();
}
