import { AgentPortError } from '@canopy/agent-actions';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerRequest,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { parseChatAgentSentInfo } from '@canopy/protocol/remote-control/shell';
import { UnreadApprovalsError } from '../agent-actions/desktop-environment-port';
import {
  AgentSenderContextError,
  LastingAgentSenderRefusal,
  agentSendTargetReadiness,
  parseAgentSenderProvenance,
  revalidateAgentSenderRequest,
} from '../agent-messaging/sender-context';
import { getApprovalAuthorityRevision } from '../approvals/rule-revisions';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isMissingProjectTarget } from '../lib/project-owner';
import type { DaemonPipelineOwnerAnswer } from '../pipelines/daemon-pipeline-owner';
import {
  DiscoveryError,
  UnreadProjectError,
} from '../project-discovery/errors';
import { isDaemonChatTerminalDriven } from '../services/agent-chat-admission-reads';
import { watcherDeliveryAuthorityGeneration } from '../services/watcher-delivery-authority';

type AgentSendCheckRequest = Extract<
  WorkerPipelineOwnerRequest,
  { readonly action: 'owner.chat.agentSend.check' }
>;
type AgentSendAnswer = Extract<
  WorkerPipelineOwnerResult,
  { readonly kind: 'chat.agentSend.check' }
>['answer'];

const CHECK_TRIES = 3;
const REFUSAL_MESSAGE_MAX = 2_000;
const SENDER_PROJECT_GONE =
  "The project this message was sent from no longer exists, so the message wasn't sent.";

const unknown = (code: string): AgentSendAnswer => ({
  status: 'unknown',
  code,
});

const refused = (code: string, message: string): AgentSendAnswer => ({
  status: 'refused',
  code,
  message: message.slice(0, REFUSAL_MESSAGE_MAX) || code,
});

function sendRequestOf({
  projectId,
  worktreeId,
  chatId,
  messageId,
  agentSend: { agentSent, provenance, hiddenContext, setup },
}: AgentSendCheckRequest): ChatSendMessageRequest {
  return {
    projectId,
    worktreeId,
    chatId,
    userMessageId: messageId,
    text: '',
    agentSent: parseChatAgentSentInfo(agentSent) ?? undefined,
    agentSenderProvenance: parseAgentSenderProvenance(provenance) ?? undefined,
    hiddenContext,
    ...(setup && { agentSendSetup: setup }),
  };
}

function isDefiniteNo(error: unknown): boolean {
  if (
    error instanceof UnreadApprovalsError ||
    error instanceof UnreadProjectError
  )
    return false;
  if (error instanceof LastingAgentSenderRefusal) return true;
  if (error instanceof AgentSenderContextError)
    return (
      error.code !== 'owner_context_unavailable' &&
      error.code !== 'target_not_ready' &&
      (error.cause === undefined || isDefiniteNo(error.cause))
    );
  if (error instanceof AgentPortError || error instanceof DiscoveryError)
    return (
      error.code === 'not_found' || error.code === 'authorization_conflict'
    );
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'not_found' ||
      error.payload.kind === 'permission_denied')
  );
}

async function answerFor(
  error: unknown,
  request: ChatSendMessageRequest,
): Promise<AgentSendAnswer> {
  if (error instanceof AgentSenderContextError && isDefiniteNo(error))
    return refused(error.code, error.message);
  const sender = request.agentSenderProvenance?.sender;
  if (
    sender?.kind === 'project' &&
    (await isMissingProjectTarget({
      projectId: sender.projectId,
      worktreeId: sender.taskId,
    }))
  )
    return refused('not_found', SENDER_PROJECT_GONE);
  logMainProcessWarn(
    '[agent-send-check] the sender could not be checked; the message keeps waiting',
    error,
  );
  return unknown(
    error instanceof AgentSenderContextError ? error.code : 'check_failed',
  );
}

async function isNotReady(request: ChatSendMessageRequest): Promise<boolean> {
  const { agentSendSetup, projectId, worktreeId, chatId } = request;
  if (!agentSendSetup) return false;
  if ((await agentSendTargetReadiness(request)) === 'pending') return true;
  return (
    agentSendSetup.startedChat === true &&
    chatId !== undefined &&
    (await isDaemonChatTerminalDriven({ projectId, worktreeId, chatId }))
  );
}

async function checkSender(
  request: ChatSendMessageRequest,
  signal: AbortSignal,
): Promise<AgentSendAnswer> {
  for (let tries = 0; tries < CHECK_TRIES; tries += 1) {
    const generation = watcherDeliveryAuthorityGeneration();
    const approvals = getApprovalAuthorityRevision();
    let answer: AgentSendAnswer = { status: 'allowed' };
    try {
      await revalidateAgentSenderRequest(request, {
        isQueued: true,
      });
      if (await isNotReady(request)) answer = unknown('target_not_ready');
    } catch (error) {
      answer = await answerFor(error, request);
    }
    if (signal.aborted) return unknown('aborted');
    if (
      generation === watcherDeliveryAuthorityGeneration() &&
      approvals === getApprovalAuthorityRevision()
    )
      return answer;
  }
  return unknown('authority_changed');
}

export async function answerAgentSendCheckOwnerRequest(
  { request }: Pick<WorkerPipelineHostRequest, 'request'>,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  if (request.action !== 'owner.chat.agentSend.check')
    return {
      result: {
        status: 'failure',
        failureReason: null,
        message: 'This agent message check is not served here.',
        outputs: {},
      },
    };
  const answer = isBotProjectId(request.projectId)
    ? unknown('bot_target_not_served')
    : await checkSender(sendRequestOf(request), signal);
  return {
    result: {
      status: 'owner',
      value: { kind: 'chat.agentSend.check', answer },
    },
  };
}
