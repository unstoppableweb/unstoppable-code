import type {
  MemoryChatSearchResult,
  MemoryChatExcerptResult,
} from '@canopy/protocol/canopy-core';
import { randomUUID } from 'node:crypto';
import {
  IPC_CHANNELS,
  type AgentProviderType,
  type ChatModel,
  type McpAskUserEvent,
  type McpQuestion,
  type McpQuestionAnswer,
  isPipelineEditorChatScope,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  asksForDaemonTurn,
  hideQuestionsForDaemonTurn,
} from '../approvals/daemon-turn-requests';
import {
  sendToWindow,
  sendToWindowDetailed,
  type SendableBrowserWindow,
} from '../lib/window-send';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { getAttentionTracker } from '../services/attention-tracker';
import {
  chatQuestionsGoToDaemon,
  consumeChatPendingQuestion,
  isChatQuestionSettled,
  upsertChatPendingQuestion,
} from '../canopy-runtime/main-held-questions';
import {
  clearAskUserRequestCancellation,
  createPendingRequest,
  isPendingRequestOpen,
  rejectRequest,
} from '../mcp/pending-requests';
import {
  loadScriptOutputSnapshot,
  type ScriptOutputSnapshot,
} from '../mcp/script-output';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  PLAN_COMMENT_HANDOFF_GRACE_MS,
  readScopedPlanCommentThreads,
  waitForSubmittedPlanCommentThread,
  type PlanCommentThreadOwner,
} from '../lib/plan-persistence';
import { replyToPlanCommentThread } from '../lib/plan-comment-reply';
import { getPlanFileSyncService } from '../lib/plan-file-sync';
import { hasTrackedPlanStorage } from '../lib/tracked-plan-scope';
import {
  readReviewCommentThread,
  replyToReviewCommentThread,
} from './review-comment-core-client';
import {
  readFileCommentThreads,
  respondToFileComment,
} from './file-comment-core-client';
import {
  readWorktreePipelineYaml,
  type PipelineYamlReadRequest,
  type PipelineYamlReadResult,
} from './pipeline-yaml-reader';
import type { GetGitPreferencesInput } from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import {
  getCanopyToolComments,
  respondToCanopyToolComment,
  type CanopyToolCommentReply,
  type CanopyToolCommentStores,
} from '@canopy/execution-engine/node/canopy-tools/comment-threads';
import {
  loadCanopyToolGitPreferences,
  queryCanopyToolChatExcerpt,
  queryCanopyToolChatHistory,
  readCanopyToolChatExcerpt,
  readCanopyToolMemory,
  saveCanopyToolMemory,
  searchCanopyToolChats,
  searchCanopyToolMemory,
  type CanopyToolCallerHost,
  type CanopyToolChatHistoryScope,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import { activeAgentCoreOperations } from './active-agent-core-operations';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { registerSecretForm } from '../agent-secrets/daemon-broker';
import { getChatStateService } from '../services/chat-state-service';
import { markPersonOnlyChatQuestion } from '../chat-questions/remote-answers';

const DESKTOP_TOOL_CALLER: CanopyToolCallerHost = {
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
};

export function loadGitPreferences(
  request: GetGitPreferencesInput,
): Promise<string> {
  return loadCanopyToolGitPreferences(
    activeAgentCoreOperations('gitPreferences'),
    DESKTOP_TOOL_CALLER,
    request,
  );
}

export function saveLocalMemory(
  options: Parameters<typeof saveCanopyToolMemory>[2],
): Promise<string> {
  return saveCanopyToolMemory(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

export function searchLocalMemory(
  options: Parameters<typeof searchCanopyToolMemory>[2],
): Promise<string> {
  return searchCanopyToolMemory(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

export function readLocalMemory(
  options: Parameters<typeof readCanopyToolMemory>[2],
): Promise<string> {
  return readCanopyToolMemory(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

type AnswersRequest = Parameters<typeof askInWindow>[0];

export async function requestAnswersFromRenderer(
  options: AnswersRequest,
): Promise<McpQuestionAnswer[]> {
  if (!asksForDaemonTurn(options)) return askInWindow(options);
  const { questions, answered } = await hideQuestionsForDaemonTurn(
    options,
    options.questions,
  );
  return answered(await askInWindow({ ...options, questions }));
}

async function askInWindow(options: {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  questions: McpQuestion[];
  getWindow: () => SendableBrowserWindow | null;
  toolUseId?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  onAwaitingUser?: () => void;
  askUserTimeoutMs?: number;
  onRequestCreated?: (requestId: string) => void;
  signal?: AbortSignal;
  personOnly?: boolean;
  daemonTurnMessageId?: string;
}): Promise<McpQuestionAnswer[]> {
  if (options.signal?.aborted) throw new Error('ask_user_cancelled');

  const requestId = randomUUID();
  if (options.personOnly) {
    markPersonOnlyChatQuestion(requestId);
    if (options.toolUseId) markPersonOnlyChatQuestion(options.toolUseId);
  }
  const payload: McpAskUserEvent = {
    requestId,
    projectId: options.projectId,
    worktreeId: options.worktreeId,
    chatId: options.chatId,
    questions: options.questions,
    ...(options.toolUseId ? { toolUseId: options.toolUseId } : {}),
  };
  let closeForm: (() => void) | undefined;
  let daemonForm = false;
  let consumePromise: Promise<void> | undefined;
  const questionScope = {
    projectId: options.projectId,
    worktreeId: options.worktreeId,
  };
  const consumePending = (): Promise<void> => {
    if (daemonForm) {
      clearAskUserRequestCancellation(requestId);
      return Promise.resolve();
    }
    consumePromise ??= consumeChatPendingQuestion(requestId, () =>
      getChatStateService().consumePendingQuestion(
        questionScope,
        options.chatId,
        requestId,
      ),
    );
    return consumePromise;
  };
  const consumeAndExpire = async (): Promise<void> => {
    await consumePending();
    sendToWindow(options.getWindow(), IPC_CHANNELS.mcpExpireAskUser, {
      requestId,
    });
  };

  let cancelled = false;
  let persistenceStarted = false;
  let upsertPromise: Promise<void> | undefined;
  let notifyAbort: (() => void) | undefined;
  const abortPromise = new Promise<void>((resolve) => {
    notifyAbort = resolve;
  });
  const cleanupAfterAbort = async (): Promise<void> => {
    await Promise.resolve();
    if (!persistenceStarted) {
      clearAskUserRequestCancellation(requestId);
      return;
    }
    await upsertPromise?.catch(() => undefined);
    await consumeAndExpire();
  };

  const pendingAnswers = createPendingRequest(requestId, options.sessionKey, {
    scope: {
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      chatId: options.chatId,
    },
    ...(options.askUserTimeoutMs !== undefined && options.askUserTimeoutMs > 0
      ? {
          timeoutMs: options.askUserTimeoutMs,
          onTimeout: (): void => {
            void consumeAndExpire().catch(() => undefined);
          },
        }
      : {}),
  });
  void pendingAnswers.catch(() => undefined);
  if (!isPendingRequestOpen(requestId)) throw new Error('ask_user_no_client');
  const abortPendingRequest = (): void => {
    if (cancelled) return;
    if (!rejectRequest(requestId, 'ask_user_cancelled')) return;
    cancelled = true;
    notifyAbort?.();
    void cleanupAfterAbort().catch(() => undefined);
  };
  options.signal?.addEventListener('abort', abortPendingRequest, {
    once: true,
  });
  try {
    try {
      if (options.signal?.aborted) abortPendingRequest();
      if (cancelled) throw new Error('ask_user_cancelled');
      try {
        const first = options.questions[0];
        if (first?.secretRequest) {
          if (
            !options.personOnly ||
            !first.secret ||
            options.questions.length !== 1
          )
            throw new Error('Invalid secret request.');
          const scope = {
            projectId: options.projectId,
            worktreeId: options.worktreeId,
            chatId: options.chatId,
          };
          daemonForm =
            chatQuestionsGoToDaemon() ||
            getChatStateService().isDaemonScope(scope);
          const opening = registerSecretForm(requestId, scope, {
            window: options.getWindow(),
            request: first.secretRequest,
            questionText: first.question,
            daemonScope: daemonForm,
          }).then((close) => {
            if (cancelled || !isPendingRequestOpen(requestId)) close();
            else closeForm = close;
          });
          await Promise.race([opening, abortPromise]);
          if (
            cancelled ||
            options.signal?.aborted ||
            !isPendingRequestOpen(requestId)
          )
            throw new Error('ask_user_cancelled');
        }
        persistenceStarted = true;
        const question = {
          requestId,
          chatId: options.chatId,
          questions: options.questions,
          ...(options.toolUseId ? { toolUseId: options.toolUseId } : {}),
        };
        upsertPromise = daemonForm
          ? Promise.resolve()
          : upsertChatPendingQuestion(
              questionScope,
              question,
              () =>
                getChatStateService().upsertPendingQuestion(
                  questionScope,
                  question,
                ),
              undefined,
              options.daemonTurnMessageId,
            );
      } catch (error) {
        upsertPromise = Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      if (options.signal?.aborted) abortPendingRequest();
      if (options.signal) await Promise.race([upsertPromise, abortPromise]);
      else await upsertPromise;
    } catch (error) {
      if (cancelled) throw new Error('ask_user_cancelled');
      rejectRequest(requestId, 'ask_user_persistence_failed');
      clearAskUserRequestCancellation(requestId);
      throw error;
    }
    if (cancelled || options.signal?.aborted) {
      abortPendingRequest();
      throw new Error('ask_user_cancelled');
    }
    options.onRequestCreated?.(requestId);

    const win = options.getWindow();
    if (cancelled || options.signal?.aborted) {
      abortPendingRequest();
      throw new Error('ask_user_cancelled');
    }
    const settled = isChatQuestionSettled(requestId);
    const delivery = settled
      ? undefined
      : sendToWindowDetailed(win, IPC_CHANNELS.mcpAskUser, payload);
    if (delivery && !delivery.delivered) {
      getExecutionObservabilityIngest().recordSessionDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'ask_user_request_undelivered',
        sessionKey: options.sessionKey,
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
        providerType: options.providerType ?? 'unknown',
        ...(options.model ? { model: options.model } : {}),
        sendFailureReason: delivery.reason,
      });
    }
    options.onAwaitingUser?.();
    getExecutionObservabilityIngest().pauseChatTurn(
      options.projectId,
      options.worktreeId,
      options.chatId,
    );
    const askUserDetail = options.questions.find(
      (question) => question.secret !== true,
    )?.question;
    if (!settled)
      getAttentionTracker().mark({
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
        state: 'needs_input',
        reason: 'ask_user',
        sourceId: `ask-user:${requestId}`,
        ...(askUserDetail !== undefined ? { detail: askUserDetail } : {}),
      });
    try {
      return await pendingAnswers;
    } finally {
      if (!cancelled) await consumePending().catch(() => undefined);
      getExecutionObservabilityIngest().resumeChatTurn(
        options.projectId,
        options.worktreeId,
        options.chatId,
      );
      getAttentionTracker().clear(
        options.projectId,
        options.worktreeId,
        options.chatId,
        `ask-user:${requestId}`,
      );
    }
  } finally {
    closeForm?.();
    if (daemonForm)
      sendToWindow(options.getWindow(), IPC_CHANNELS.mcpExpireAskUser, {
        requestId,
      });
    options.signal?.removeEventListener('abort', abortPendingRequest);
  }
}

export async function loadWorktreeScriptOutput(options: {
  projectId: string;
  worktreeId: string;
  scriptId: string;
  repo?: string;
  maxLines?: number;
}): Promise<ScriptOutputSnapshot> {
  if (isCoworkWorkspace(options.projectId)) {
    return {
      found: false,
      lines: [],
      error:
        'GetScriptOutput is only available for worktree chats, not standalone chats.',
    };
  }
  if (
    isBotProjectId(options.projectId) ||
    isPipelineEditorChatScope(options.projectId, options.worktreeId)
  ) {
    return {
      found: false,
      lines: [],
      error:
        'GetScriptOutput requires a real worktree; assistant sentinel ids are not valid script targets.',
    };
  }

  return loadScriptOutputSnapshot({
    projectId: options.projectId,
    worktreeId: options.worktreeId,
    scriptId: options.scriptId,
    repo: options.repo,
    maxLines: options.maxLines,
  });
}

export type RespondToCommentInSessionResult = CanopyToolCommentReply;

export interface GetCommentThreadInSessionResult {
  ok: boolean;
  text: string;
  error?: string;
}

async function readPlanFileForAgent(
  owner: PlanCommentThreadOwner,
): Promise<string | null> {
  try {
    const materialized = await getPlanFileSyncService().materializePlanFile(
      {
        projectId: owner.projectId,
        worktreeId: owner.worktreeId,
        planId: owner.planId,
      },
      { flush: false },
    );
    return materialized?.filePath ?? null;
  } catch {
    return null;
  }
}

function sessionCommentStores(scope: {
  projectId: string;
  worktreeId: string;
}): CanopyToolCommentStores {
  return {
    readFileThreads: (threadId) =>
      readFileCommentThreads({
        ...scope,
        ...(threadId !== undefined ? { threadId } : {}),
      }),
    readReviewThreads: (threadId) =>
      readReviewCommentThread({
        ...scope,
        ...(threadId !== undefined ? { threadId } : {}),
      }),
    readPlanThreads: (threadId) =>
      hasTrackedPlanStorage(scope.projectId)
        ? readScopedPlanCommentThreads({
            ...scope,
            ...(threadId !== undefined ? { threadId } : {}),
          })
        : Promise.resolve(null),
    awaitPlanSubmission: ({ owner, thread }) =>
      waitForSubmittedPlanCommentThread(
        {
          projectId: owner.projectId,
          worktreeId: owner.worktreeId,
          planId: owner.planId,
          threadId: thread.id,
        },
        PLAN_COMMENT_HANDOFF_GRACE_MS,
      ),
    planFile: readPlanFileForAgent,
    replyToFileThread: (request) =>
      respondToFileComment({ ...scope, ...request }),
    replyToReviewThread: (request) =>
      replyToReviewCommentThread({ ...scope, ...request }),
    replyToPlanThread: (owner, { threadId, body, resolve }) =>
      replyToPlanCommentThread({
        projectId: owner.projectId,
        worktreeId: owner.worktreeId,
        planId: owner.planId,
        threadId,
        body,
        resolve,
        requireSubmittedThread: true,
      }),
  };
}

export async function respondToFileCommentInSession(options: {
  projectId: string;
  worktreeId: string;
  threadId: string;
  body: string;
  resolve: boolean;
}): Promise<RespondToCommentInSessionResult> {
  const { projectId, worktreeId, threadId, body, resolve } = options;
  return respondToCanopyToolComment(
    sessionCommentStores({ projectId, worktreeId }),
    { threadId, body, resolve },
  );
}

export async function getFileCommentsInSession(options: {
  projectId: string;
  worktreeId: string;
  threadId?: string;
}): Promise<GetCommentThreadInSessionResult> {
  const { projectId, worktreeId, threadId } = options;
  return getCanopyToolComments(
    sessionCommentStores({ projectId, worktreeId }),
    threadId !== undefined ? { threadId } : {},
  );
}

export async function loadWorktreePipelineYaml(
  options: PipelineYamlReadRequest,
): Promise<PipelineYamlReadResult> {
  if (
    isBotProjectId(options.projectId) ||
    isPipelineEditorChatScope(options.projectId, options.worktreeId)
  ) {
    return {
      ok: false,
      error:
        'ReadPipelineYaml requires a real worktree; assistant sentinel ids are not valid pipeline targets.',
    };
  }

  return readWorktreePipelineYaml(options);
}

export type ChatHistoryToolScope = CanopyToolChatHistoryScope;

export function queryChatHistory(
  options: ChatHistoryToolScope & { query: string; limit: number },
): Promise<MemoryChatSearchResult> {
  return queryCanopyToolChatHistory(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

export function queryChatExcerpt(
  options: ChatHistoryToolScope & { matchId: string },
): Promise<MemoryChatExcerptResult> {
  return queryCanopyToolChatExcerpt(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

export function searchChats(
  options: ChatHistoryToolScope & { query: string; limit: number },
): Promise<string> {
  return searchCanopyToolChats(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

export function readChatExcerpt(
  options: ChatHistoryToolScope & { matchId: string },
): Promise<string> {
  return readCanopyToolChatExcerpt(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}
