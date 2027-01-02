import type { AutomationRunResult } from '@canopy/desktop-shared/types';
import type {
  ExecutionEvent,
  ExecutionState,
  PipelineChatSendRecord,
} from '@canopy/execution-engine/types/pipeline';
import { listExecutionChatSends } from '@canopy/execution-engine/node/pipelines/executor/chat-sends';
import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { logMainProcessError } from '../lib/main-process-logging';
import { workflowRunOutcome } from '@canopy/core-runtime/node/automation/occurrences';
import { executionOutOfAiCredits } from './credits-hold';

export type AutomationRunChatFields = Pick<
  AutomationRunResult,
  | 'appAdvisorChatId'
  | 'standaloneChatId'
  | 'projectId'
  | 'worktreeId'
  | 'chatId'
  | 'userMessageId'
>;

export function automationRunResultFromChatSend(
  record: PipelineChatSendRecord,
  projectType: 'code' | 'cowork' | undefined,
): AutomationRunChatFields {
  const { address, userMessageId } = record;
  if (address.kind === 'bot')
    return {
      appAdvisorChatId: address.chatId,
      ...(isBotId(address.botId) && address.botId !== APP_ADVISOR_BOT_ID
        ? { projectId: projectIdForBotId(address.botId) }
        : {}),
      userMessageId,
    };
  if (projectType === 'cowork')
    return {
      standaloneChatId: address.chatId,
      projectId: address.projectId,
      userMessageId,
    };
  return {
    projectId: address.projectId,
    worktreeId: address.taskId,
    chatId: address.chatId,
    userMessageId,
  };
}

export function lastChatSendRunResult(
  state: ExecutionState,
): AutomationRunChatFields | undefined {
  const sends = listExecutionChatSends(state);
  const last = sends[sends.length - 1];
  if (!last) return undefined;
  return automationRunResultFromChatSend(
    last,
    last.address.kind === 'project'
      ? isCoworkWorkspace(last.address.projectId)
        ? 'cowork'
        : 'code'
      : undefined,
  );
}

interface FailedChatSend {
  readonly error?: string;
  readonly result: Pick<AutomationRunResult, 'delivery' | 'attemptedMessageId'>;
}

function failedSendResult({
  state,
  message_id: messageId,
}: Record<string, string>): FailedChatSend['result'] {
  if (state === 'not_sent') return { delivery: 'not_sent' };
  if (state !== 'unconfirmed') return {};
  return {
    delivery: 'unconfirmed',
    ...(messageId && { attemptedMessageId: messageId }),
  };
}

export function failedChatSend(
  state: ExecutionState,
): FailedChatSend | undefined {
  for (const [jobId, job] of Object.entries(state.jobs)) {
    const definition =
      state.job_definitions[jobId] ?? state.pipeline_snapshot.jobs[jobId];
    for (const [stepId, step] of Object.entries(job.steps))
      if (
        step.status === 'failure' &&
        definition?.steps.find(({ id }) => id === stepId)?.uses ===
          'builtin/send-agent-message'
      ) {
        const error = step.error?.trim();
        return {
          ...(error && { error }),
          result: failedSendResult(step.outputs),
        };
      }
  }
  return undefined;
}

const handedOver = new Map<string, string>();
const pausedSends = new Set<string>();

export function rememberPausedSend(executionId: string): void {
  pausedSends.add(executionId);
}

function notePausedSend(executionId: string, paused: boolean): void {
  void import('./service')
    .then(({ getAutomationsService }) =>
      getAutomationsService().recordPausedChatSend(executionId, paused),
    )
    .catch((error: unknown) =>
      logMainProcessError(
        'Failed to record that a scheduled message goes on',
        error,
      ),
    );
}

export function noteAutomationPipelineEvent(event: ExecutionEvent): void {
  const { state, executionId } = event;
  if (state.initiator?.kind !== 'automation') return;
  const ended =
    state.status === 'success' ||
    state.status === 'failure' ||
    state.status === 'cancelled';
  const sends = listExecutionChatSends(state);
  const last = sends[sends.length - 1]?.userMessageId;
  if (state.status === 'running' && pausedSends.delete(executionId))
    notePausedSend(executionId, false);
  if (ended) handedOver.delete(executionId);
  if (last === undefined || (!ended && handedOver.get(executionId) === last))
    return;
  if (!ended) handedOver.set(executionId, last);
  void import('./service')
    .then(({ getAutomationsService }) =>
      getAutomationsService().recordPipelineRunChatSend(event),
    )
    .catch((error: unknown) =>
      logMainProcessError(
        'Failed to record the chat an automation pipeline sent to',
        error,
      ),
    );
}

export function settleAutomationPipelineRun(event: ExecutionEvent): void {
  const { state, executionId } = event;
  if (state.initiator?.kind !== 'automation') return;
  if (state.status === 'paused' && executionOutOfAiCredits(state)) {
    void import('./service')
      .then(({ getAutomationsService }) =>
        getAutomationsService().holdForCreditsPausedWorkflow(executionId),
      )
      .catch((error: unknown) =>
        logMainProcessError(
          'Failed to hold a schedule that ran out of credits',
          error,
        ),
      );
    return;
  }
  if (workflowRunOutcome(state.status) === null) return;
  settleRun(executionId, state);
}

export function settleDiscardedPipelineRun(executionId: string): void {
  settleRun(executionId, 'discarded');
}

function settleRun(
  executionId: string,
  end: ExecutionState | 'discarded',
): void {
  void import('./service')
    .then(({ getAutomationsService }) =>
      getAutomationsService().settleWorkflowRun(executionId, end),
    )
    .catch((error: unknown) =>
      logMainProcessError('Failed to record how a workflow ended', error),
    );
}
