import { randomUUID } from 'node:crypto';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import { getSession } from '@canopy/core-runtime/node/agent/session';
import { getStoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import {
  isTerminalBackedInterfaceMode,
  type ChatCancelRequest,
  type ChatCancelResult,
  type ChatResumeStoppedTurnResult,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  isMainHostedPromptQueued,
  runningMainHostedTurn,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import {
  resolveBotEffectTarget,
  runResolvedBotEffect,
} from '../bots/bot-effect-admission';
import { assertAgentsStopped } from '../canopy-runtime/main-hosted-stopping-agents';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { dispatchLocalWorktreeChatMessage } from './chat-service';
import {
  readHostSendChat,
  readMainHostedChatTail,
} from './main-hosted-host-chat';
import { withMainPromptStopWatch } from './main-prompt-stop-watch';

export const STOPPED_TURN_CONTINUATION_PROMPT =
  'Continue from where you left off. Do not repeat work that is already complete.';

type HostedTurn = NonNullable<ReturnType<typeof runningMainHostedTurn>>;

export function resumableHostedTurn(
  chat: ChatCancelRequest,
  expectedUserMessageId?: string,
): HostedTurn | undefined {
  if (
    isBotProjectId(chat.projectId) ||
    isCoworkWorkspace(chat.projectId) ||
    chat.projectId === PIPELINE_EDITOR_PROJECT_ID
  )
    return undefined;
  const turn = runningMainHostedTurn(chat);
  const request = turn?.inputRequests?.[0];
  if (
    !turn?.promptSent ||
    turn.isWake ||
    turn.mayHoldRemoteInput ||
    !request ||
    request.agentSent !== undefined ||
    request.packageOverlay !== undefined ||
    isTerminalBackedInterfaceMode(request.interfaceMode) ||
    (expectedUserMessageId !== undefined &&
      turn.target.userMessageId !== expectedUserMessageId) ||
    !getSession(
      chat.projectId,
      chat.worktreeId,
      chat.chatId,
    )?.getProviderSessionId?.()
  )
    return undefined;
  return turn;
}

export function offerHostedResume(
  turn: HostedTurn | undefined,
): ChatCancelResult {
  if (!turn?.endedByStop) return {};
  const { userMessageId } = turn.target;
  const resumes = getStoppedTurnResumeService();
  const offer = resumes.beginOffer(turn.target, userMessageId);
  return resumes.completeOffer(turn.target, offer)
    ? { resumableTurn: { userMessageId } }
    : {};
}

export function keepHostedResume(turn: HostedTurn | undefined): void {
  if (turn)
    getStoppedTurnResumeService().beginOffer(
      turn.target,
      turn.target.userMessageId,
    );
}

export function offerKeptResume(chat: ChatCancelRequest): ChatCancelResult {
  const resumes = getStoppedTurnResumeService();
  const userMessageId = resumes.openOffer(chat);
  if (userMessageId === undefined) return {};
  resumes.offer(chat, userMessageId);
  return { resumableTurn: { userMessageId } };
}

export async function resumeHostedTurn({
  projectId,
  worktreeId,
  chatId,
  userMessageId: stoppedMessageId,
  billing,
}: ChatCancelRequest &
  Pick<
    ChatSendMessageRequest,
    'userMessageId' | 'billing'
  >): Promise<ChatResumeStoppedTurnResult> {
  const chat = { projectId, worktreeId, chatId };
  const resumes = getStoppedTurnResumeService();
  const refusal: Pick<ChatResumeStoppedTurnResult, 'error'> = {};
  const result = await resumes.resume(
    { ...chat, userMessageId: stoppedMessageId },
    async (attemptId, _isCurrent, executionId) => {
      const userMessageId = randomUUID();
      const start = { ...chat, userMessageId };
      return withMainPromptStopWatch(start, async (watch) => {
        const endStopped = (): false => {
          resumes.settleTerminalOwnership(
            chat,
            stoppedMessageId,
            attemptId,
            executionId,
          );
          return false;
        };
        const keepOfferThroughOwnSend = (): boolean =>
          resumes.markDispatchStarted(chat, stoppedMessageId, attemptId);
        try {
          await assertAgentsStopped(chat);
          const stored = await readHostSendChat(chat);
          const newest = [...(await readMainHostedChatTail(chat))]
            .reverse()
            .find(isRootUserTurnBoundary);
          if (watch.stopped) return endStopped();
          const newerMessageEndedOffer =
            newest !== undefined && newest.id !== stoppedMessageId;
          if (!stored || newerMessageEndedOffer) return false;
          const effectTarget = resolveBotEffectTarget({ projectId });
          if (effectTarget.kind === 'unresolved') return false;
          if (!keepOfferThroughOwnSend()) return false;
          await runResolvedBotEffect(effectTarget, undefined, () =>
            dispatchLocalWorktreeChatMessage(
              {
                ...stored.options,
                ...start,
                text: STOPPED_TURN_CONTINUATION_PROMPT,
                initiationSource: 'user',
                resumesInterruptedTurn: true,
                ...(billing && { billing }),
              },
              undefined,
              false,
              undefined,
              'usage-resume',
            ),
          );
          return true;
        } catch (error) {
          if (watch.stopped) return endStopped();
          if (await isMainHostedPromptQueued(start)) return true;
          logMainProcessWarn('[chat] A stopped turn did not resume', error);
          resumes.offer(chat, stoppedMessageId);
          if (error instanceof MessageRefusedBeforeSaveError)
            refusal.error = error.message;
          throw error;
        }
      });
    },
  );
  return { ...result, ...refusal };
}
