import type {
  MemoryChatSearchResult,
  MemoryChatExcerptResult,
} from '@canopy/protocol/canopy-core';
import { describeReviewCommentContext } from '@canopy/desktop-shared/types/code-review';
import { randomUUID } from 'node:crypto';
import {
  IPC_CHANNELS,
  CODE_REVIEW_CHAT_PROJECT_ID,
  type AgentProviderType,
  type ChatModel,
  type McpAskUserEvent,
  type McpQuestion,
  type McpQuestionAnswer,
  type ReviewCommentAnchor,
  type ReviewCommentThread,
  isPipelineEditorChatScope,
} from '@canopy/desktop-shared/types';
import {
  isBotProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/protocol/ui-labels';
import { askingPipelineEditorTurn } from '../pipeline-editor/editor-turns';
import {
  ContentLineageUnavailableError,
  noteContentShared,
} from '../agent-secrets/content-lineage';
import {
  assertWorkflowTurnOwner,
  isWorkflowTurnOwnerSelectedNow,
  WorkflowTurnOwnerChangedError,
} from '../pipeline-editor/workflow-scope-access';
import {
  sendToWindow,
  sendToWindowDetailed,
  type SendableBrowserWindow,
} from '../lib/window-send';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { getAttentionTracker } from '../services/attention-tracker';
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
import { getWorkspaceType, isCoworkWorkspace } from '../lib/workspace-registry';
import {
  isPlanCommentThreadSubmitted,
  PLAN_COMMENT_HANDOFF_GRACE_MS,
  readScopedPlanCommentThreads,
  waitForSubmittedPlanCommentThread,
  type PlanCommentThreadOwner,
  type ReadScopedPlanCommentThreadsResult,
} from '../lib/plan-persistence';
import { replyToPlanCommentThread } from '../lib/plan-comment-reply';
import { getPlanFileSyncService } from '../lib/plan-file-sync';
import {
  formatPlanCommentSummaryLine,
  formatPlanCommentThread,
  hasTrackedPlanCommentStorage,
} from './plan-comment-threads';
import { getCodeReviewTarget } from '../lib/code-review-registry';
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

/** Electron main's caller identity for the session tools' operations. */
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

/**
 * The tool's plain refusal when a lineage mark can't be written, as the
 * memory tools' other refusals are text (CAN-10777); null once marked.
 */
async function lineageRefusal(
  mark: () => Promise<void>,
): Promise<string | null> {
  try {
    await mark();
    return null;
  } catch (error) {
    if (error instanceof ContentLineageUnavailableError) return error.message;
    throw error;
  }
}

export async function saveLocalMemory(
  options: Parameters<typeof saveCanopyToolMemory>[2],
): Promise<string> {
  // Memory reaches every chat's context (CAN-10777).
  const refusal = await lineageRefusal(() =>
    noteContentShared({
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      chatId: options.chatId,
    }),
  );
  if (refusal !== null) return refusal;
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

export async function requestAnswersFromRenderer(options: {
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
  /** Only a person may answer: marked before anything can see the question. */
  personOnly?: boolean;
}): Promise<McpQuestionAnswer[]> {
  if (options.signal?.aborted) throw new Error('ask_user_cancelled');

  // Phase 01f3b: a Pipeline Editor turn asks for its own owner, and only
  // while that owner is selected.
  const askingTurn = askingPipelineEditorTurn(options);
  if (askingTurn) await assertWorkflowTurnOwner(askingTurn);
  const requestId = randomUUID();
  if (options.personOnly) {
    markPersonOnlyChatQuestion(requestId);
    // The chat state also settles a question by its tool use ID.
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
  const consumePending = (): Promise<void> => {
    if (daemonForm) {
      clearAskUserRequestCancellation(requestId);
      return Promise.resolve();
    }
    consumePromise ??= getChatStateService().consumePendingQuestion(
      { projectId: options.projectId, worktreeId: options.worktreeId },
      options.chatId,
      requestId,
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
          daemonForm = getChatStateService().isDaemonScope(scope);
          const opening = registerSecretForm(requestId, scope, {
            window: options.getWindow(),
            request: first.secretRequest,
            questionText: first.question,
            daemonScope: daemonForm,
          }).then((close) => {
            // Stop can finish the tool before the daemon returns its handle.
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
        // A daemon chat's private form lives only for the broker wait. Never
        // send it to the generic chat question writer or its answer channel.
        persistenceStarted = true;
        upsertPromise = daemonForm
          ? Promise.resolve()
          : getChatStateService().upsertPendingQuestion(
              { projectId: options.projectId, worktreeId: options.worktreeId },
              {
                requestId,
                chatId: options.chatId,
                questions: options.questions,
                ...(options.toolUseId ? { toolUseId: options.toolUseId } : {}),
                ...(askingTurn
                  ? {
                      questionOwner: serializeWorkspaceContext(
                        askingTurn.originOwner,
                      ),
                    }
                  : {}),
              },
              // Checked as the question is written: once another owner is
              // selected it is neither stored nor sent to any window.
              askingTurn
                ? (): void => {
                    if (!isWorkflowTurnOwnerSelectedNow(askingTurn))
                      throw new WorkflowTurnOwnerChangedError();
                  }
                : undefined,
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
      // A write refused for its owner already opened the turn's pause, and
      // consuming the missing question is what closes it (phase 01f3b).
      if (askingTurn) await consumePending().catch(() => undefined);
      // Never persisted, so never consumed: drop it here (CAN-8168).
      clearAskUserRequestCancellation(requestId);
      throw error;
    }
    if (cancelled || options.signal?.aborted) {
      abortPendingRequest();
      throw new Error('ask_user_cancelled');
    }
    if (askingTurn) {
      try {
        await assertWorkflowTurnOwner(askingTurn);
      } catch (error) {
        // Another owner is selected now: the question is never shown.
        if (rejectRequest(requestId, 'ask_user_cancelled')) cancelled = true;
        await consumeAndExpire().catch(() => undefined);
        throw error;
      }
    }
    options.onRequestCreated?.(requestId);

    const win = options.getWindow();
    if (cancelled || options.signal?.aborted) {
      abortPendingRequest();
      throw new Error('ask_user_cancelled');
    }
    const delivery = sendToWindowDetailed(
      win,
      IPC_CHANNELS.mcpAskUser,
      payload,
    );
    if (!delivery.delivered) {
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
    // Second of the two human-blocking chokepoints (see `prompt-bridge.ts`). A
    // `secret: true` question is a credential prompt, so its text never leaves
    // the machine as push context even though the block itself still notifies.
    const askUserDetail = options.questions.find(
      (question) => question.secret !== true,
    )?.question;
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

/** Which comment store a `RespondToFileComment` reply was written to. */
export type FileCommentThreadStore = 'file' | 'review' | 'plan';

export interface RespondToCommentInSessionResult {
  ok: boolean;
  resolved: boolean;
  error?: string;
  /** Set on a successful ordinary file-comment reply. */
  store?: FileCommentThreadStore;
}

function snippet(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

export interface GetCommentThreadInSessionResult {
  ok: boolean;
  text: string;
  error?: string;
}

async function resolveFileCommentSessionScope(options: {
  projectId: string;
  worktreeId: string;
}): Promise<{ projectId: string; worktreeId: string } | null> {
  if (options.projectId !== CODE_REVIEW_CHAT_PROJECT_ID) {
    return options;
  }
  return getCodeReviewTarget(options.worktreeId);
}

const AMBIGUOUS_COMMENT_THREAD_ERROR = 'Ambiguous comment thread id.';

/**
 * Tracked-plan comment threads for a RESOLVED file-comment scope, or null when
 * the scope cannot own tracked plans (assistant sentinels, Cowork).
 */
async function readSessionPlanCommentThreads(
  scope: { projectId: string; worktreeId: string },
  threadId: string | undefined,
): Promise<ReadScopedPlanCommentThreadsResult | null> {
  if (!hasTrackedPlanCommentStorage(scope.projectId)) {
    return null;
  }
  return readScopedPlanCommentThreads({
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    ...(threadId !== undefined ? { threadId } : {}),
  });
}

/**
 * A single-thread lookup is ambiguous when the plan store itself matched more
 * than one plan, or when more than one store matched. Thread ids are only
 * unique within their own store.
 */
function isAmbiguousThreadLookup(
  plan: ReadScopedPlanCommentThreadsResult | null,
  storeMatches: readonly boolean[],
): boolean {
  if (plan && !plan.ok && plan.reason === 'ambiguous') {
    return true;
  }
  return storeMatches.filter(Boolean).length > 1;
}

type SinglePlanCommentThread = Extract<
  ReadScopedPlanCommentThreadsResult,
  { mode: 'single' }
>;

/**
 * A draft-only plan thread can be one the owner just handed off to this chat:
 * the renderer acknowledges the sent comments only after the send was
 * accepted, which can be after the agent's first tool call. Give such a thread
 * the hand-off grace to become submitted and re-read it, so the agent sees
 * the bodies it was sent instead of redacted drafts. A thread that stays
 * draft-only is returned unchanged (and stays redacted).
 */
async function awaitPlanThreadHandoff(
  scope: { projectId: string; worktreeId: string },
  match: SinglePlanCommentThread,
): Promise<SinglePlanCommentThread> {
  if (isPlanCommentThreadSubmitted(match.thread)) {
    return match;
  }
  const submitted = await waitForSubmittedPlanCommentThread(
    {
      projectId: match.owner.projectId,
      worktreeId: match.owner.worktreeId,
      planId: match.owner.planId,
      threadId: match.thread.id,
    },
    PLAN_COMMENT_HANDOFF_GRACE_MS,
  );
  if (!submitted) {
    return match;
  }
  const reread = await readSessionPlanCommentThreads(scope, match.thread.id);
  return reread && reread.ok && reread.mode === 'single' ? reread : match;
}

/**
 * The plan's editable working copy for a single-thread plan view (phase 05
 * D-K). Materializes without flushing: a missing or unedited file is
 * (re)written from the latest content, an edited file is left as the agent
 * or user wrote it, and no plan revision is ever created here. Null only when
 * the scope has no editable plan file.
 */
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
    // Reporting the editable file is best-effort; the thread stays readable.
    return null;
  }
}

export async function respondToFileCommentInSession(options: {
  projectId: string;
  worktreeId: string;
  threadId: string;
  body: string;
  resolve: boolean;
}): Promise<RespondToCommentInSessionResult> {
  const scope = await resolveFileCommentSessionScope(options);
  if (!scope) {
    return {
      ok: false,
      resolved: false,
      error: 'No code-review target registered.',
    };
  }
  const scopedOptions = { ...options, ...scope };
  const [fileThread, reviewThread, planThread] = await Promise.all([
    readFileCommentThreads(scopedOptions),
    readReviewCommentThread(scopedOptions),
    readSessionPlanCommentThreads(scope, options.threadId),
  ]);
  const planMatch =
    planThread && planThread.ok && planThread.mode === 'single'
      ? planThread
      : null;
  if (
    isAmbiguousThreadLookup(planThread, [
      fileThread.ok,
      reviewThread.ok,
      planMatch !== null,
    ])
  )
    return {
      ok: false,
      resolved: false,
      error: AMBIGUOUS_COMMENT_THREAD_ERROR,
    };
  if (planMatch) {
    // The shared reply path checks submission under the plan file lock and
    // gives a just-handed-off draft-only thread the hand-off grace before it
    // rejects with "Comment thread has not been submitted."
    const reply = await replyToPlanCommentThread({
      projectId: planMatch.owner.projectId,
      worktreeId: planMatch.owner.worktreeId,
      planId: planMatch.owner.planId,
      threadId: options.threadId,
      body: options.body,
      resolve: options.resolve,
      requireSubmittedThread: true,
    });
    if (!reply.ok || !reply.plan)
      return {
        ok: false,
        resolved: false,
        error: reply.error ?? 'Failed to post plan comment reply.',
      };
    return { ok: true, resolved: options.resolve, store: 'plan' };
  }
  if (!fileThread.ok && reviewThread.ok && reviewThread.mode === 'single') {
    if (!reviewThread.thread.comments.some((comment) => !comment.staged))
      return {
        ok: false,
        resolved: false,
        error: 'Comment thread has not been submitted.',
      };
    // The core.review adapter publishes the committed reply.
    const reply = await replyToReviewCommentThread(scopedOptions);
    if (!reply.ok || !reply.review)
      return { ok: false, resolved: false, error: reply.error };
    return { ok: true, resolved: options.resolve, store: 'review' };
  }
  // The core.annotation adapter publishes the committed reply.
  const result = await respondToFileComment(scopedOptions);
  if (!result.ok || !result.document) {
    return {
      ok: false,
      resolved: false,
      error: result.error ?? 'Failed to post file comment reply.',
    };
  }
  return { ok: true, resolved: result.resolved, store: 'file' };
}

export async function getFileCommentsInSession(options: {
  projectId: string;
  worktreeId: string;
  threadId?: string;
}): Promise<GetCommentThreadInSessionResult> {
  const scope = await resolveFileCommentSessionScope(options);
  if (!scope) {
    return {
      ok: false,
      text: '',
      error: 'No code-review target registered.',
    };
  }
  const scopedOptions = { ...options, ...scope };
  const threadId = options.threadId ? options.threadId : undefined;
  const [result, review, plan] = await Promise.all([
    readFileCommentThreads(scopedOptions),
    readReviewCommentThread(scopedOptions),
    readSessionPlanCommentThreads(scope, threadId),
  ]);
  if (threadId) {
    const planMatch = plan && plan.ok && plan.mode === 'single' ? plan : null;
    if (
      isAmbiguousThreadLookup(plan, [result.ok, review.ok, planMatch !== null])
    )
      return { ok: false, text: '', error: AMBIGUOUS_COMMENT_THREAD_ERROR };
    if (planMatch) {
      const current = await awaitPlanThreadHandoff(scope, planMatch);
      return {
        ok: true,
        text: formatPlanCommentThread({
          owner: current.owner,
          thread: current.thread,
          planFile: await readPlanFileForAgent(current.owner),
        }),
      };
    }
    if (result.ok && result.mode === 'single')
      return {
        ok: true,
        text: [
          `File: ${result.filePath}`,
          formatSingleReviewThread(result.thread),
        ].join('\n'),
      };
    if (review.ok && review.mode === 'single')
      return {
        ok: true,
        text: [
          'Review storage (diff/diagram view; legacy coordinates may be outdated)',
          formatSingleReviewThread(reviewThreadForDisplay(review.thread)),
        ].join('\n'),
      };
    return { ok: false, text: '', error: 'Comment thread not found.' };
  }
  if (!result.ok) return { ok: false, text: '', error: result.error };
  const files = result.mode === 'all' ? result.threads : [];
  const reviews = review.ok && review.mode === 'all' ? review.threads : [];
  // Draft-only plan threads have nothing submitted for the agent to act on.
  const plans =
    plan && plan.ok && plan.mode === 'all'
      ? plan.threads.filter(({ thread }) =>
          isPlanCommentThreadSubmitted(thread),
        )
      : [];
  const summaries = [
    ...files.map(
      ({ filePath, thread }) =>
        `- ${thread.id} [${thread.status}] ${thread.comments.length} comment(s): ${filePath} ${formatReviewAnchorLocation(thread.anchor)} [${describeReviewCommentContext(thread.anchor)}; anchor ${thread.anchorState}]`,
    ),
    ...reviews.map(
      (thread) =>
        `- ${thread.id} [${thread.status}] Review: ${formatReviewAnchorLocation(thread.anchor)} [${describeReviewCommentContext(reviewThreadForDisplay(thread).anchor)}; anchor ${reviewThreadForDisplay(thread).anchorState}]`,
    ),
    ...plans.map(({ owner, thread }) =>
      formatPlanCommentSummaryLine(owner, thread),
    ),
  ];
  return {
    ok: true,
    text: summaries.length
      ? [
          `${summaries.length} open file/diff/diagram/plan comment thread(s):`,
          ...summaries,
        ].join('\n')
      : 'No open file or plan comment threads.',
  };
}

/**
 * Post an agent reply to a code-review comment thread, optionally resolving
 * it. The code-review sentinel's `worktreeId` is the composite scope key
 * (`projectId--worktreeId`); the code-review registry supplies the real
 * `(projectId, worktreeId)` pair the reply is dispatched for. The review
 * adapter emits `codeReviewUpdated` after it commits, so the review modal
 * updates live.
 */
export async function respondToReviewCommentInSession(options: {
  worktreeId: string;
  threadId: string;
  body: string;
  resolve: boolean;
}): Promise<RespondToCommentInSessionResult> {
  const ref = await getCodeReviewTarget(options.worktreeId);
  if (!ref) {
    return {
      ok: false,
      resolved: false,
      error: 'No code-review target registered.',
    };
  }

  // The core.review adapter publishes the committed reply.
  const result = await replyToReviewCommentThread({
    projectId: ref.projectId,
    worktreeId: ref.worktreeId,
    threadId: options.threadId,
    body: options.body,
    resolve: options.resolve,
  });
  if (!result.ok || !result.review) {
    return {
      ok: false,
      resolved: false,
      error: result.error ?? 'Failed to post comment reply.',
    };
  }

  return { ok: true, resolved: options.resolve };
}

function formatReviewAnchorLocation(anchor: ReviewCommentAnchor): string {
  if (anchor.unanchored === true) {
    return 'unanchored (general note)';
  }
  if (anchor.source === 'diagram') {
    const kind = anchor.diagramKind ?? 'diagram';
    return `${kind} diagram node "${snippet(anchor.quote, 120)}"`;
  }
  const path = anchor.repoId
    ? `${anchor.repoId}/${anchor.filePath ?? '(unknown file)'}`
    : (anchor.filePath ?? '(unknown file)');
  const lines =
    anchor.lineStart !== undefined
      ? anchor.lineEnd !== undefined
        ? `:${anchor.lineStart}-${anchor.lineEnd}`
        : `:${anchor.lineStart}`
      : '';
  const side = anchor.side ? ` (${anchor.side})` : '';
  return `${path}${lines}${side}`;
}

function reviewThreadForDisplay(
  thread: ReviewCommentThread,
): ReviewCommentThread {
  if (thread.anchor.source === 'diagram') return thread;
  return {
    ...thread,
    anchor: { ...thread.anchor, view: 'diff' },
    anchorState: thread.anchor.diff ? thread.anchorState : 'outdated',
  };
}

function formatSingleReviewThread(thread: ReviewCommentThread): string {
  const lines = [
    `Thread ${thread.id} [${thread.status}] (anchor ${thread.anchorState})`,
    `Anchor: ${formatReviewAnchorLocation(thread.anchor)}`,
    `Context: ${describeReviewCommentContext(thread.anchor)}`,
    'Quote:',
    '```',
    thread.anchor.quote,
    '```',
    '',
    'Comments:',
  ];
  if (thread.comments.length === 0) {
    lines.push('(no comments yet)');
  } else {
    for (const comment of thread.comments) {
      const body = comment.staged === true ? '[redacted draft]' : comment.body;
      lines.push(
        `- [${comment.author}] ${comment.createdAt}${comment.staged ? ' (staged draft)' : ''}: ${body}`,
      );
    }
  }
  return lines.join('\n');
}

function formatOpenReviewThreadSummary(threads: ReviewCommentThread[]): string {
  const open = threads.filter((thread) => thread.status === 'open');
  if (open.length === 0) {
    return 'No open comment threads.';
  }
  const lines = [`${open.length} open comment thread(s):`];
  for (const thread of open) {
    lines.push(
      `- ${thread.id} [${thread.status}] ${thread.comments.length} comment(s): ${formatReviewAnchorLocation(thread.anchor)}`,
    );
  }
  return lines.join('\n');
}

/**
 * Read code-review comment thread history for the agent. The code-review
 * sentinel's `worktreeId` is the composite scope key (`projectId--worktreeId`);
 * the code-review registry supplies the real `(projectId, worktreeId)` pair.
 * Returns a pre-formatted text view: a single thread's anchored excerpt and
 * history when `threadId` is given, or an open-thread summary otherwise.
 * Read-only — mirrors the read side of the plan-explore tooling.
 */
export async function getReviewCommentThreadInSession(options: {
  worktreeId: string;
  threadId?: string;
}): Promise<GetCommentThreadInSessionResult> {
  const ref = await getCodeReviewTarget(options.worktreeId);
  if (!ref) {
    return {
      ok: false,
      text: '',
      error: 'No code-review target registered.',
    };
  }

  const result = await readReviewCommentThread({
    projectId: ref.projectId,
    worktreeId: ref.worktreeId,
    ...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
  });
  if (!result.ok) {
    return { ok: false, text: '', error: result.error };
  }

  return {
    ok: true,
    text:
      result.mode === 'single'
        ? formatSingleReviewThread(result.thread)
        : formatOpenReviewThreadSummary(result.threads),
  };
}

export async function loadWorktreePipelineYaml(
  options: PipelineYamlReadRequest,
): Promise<PipelineYamlReadResult> {
  // Cowork chats are allowed: the reader resolves the cowork workspace root
  // via `resolveWorktreeCwd`, and stored/bundled pipeline YAML is directory-
  // safe to read from there.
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

/**
 * A chat search or excerpt carries chats' text into the caller's: those of
 * its project, or of Personal Chats, which the Orchestrator and a chat
 * outside a project search instead (CAN-10777). Recorded before the read.
 */
async function noteChatHistoryRead(scope: {
  projectId: string;
  worktreeId: string;
}): Promise<void> {
  // A legacy standalone chat searches the project its worktree id names,
  // while some losses are still kept under the legacy scope.
  const projectId =
    scope.projectId === STANDALONE_CHAT_PROJECT_ID
      ? scope.worktreeId
      : scope.projectId;
  if (projectId !== scope.projectId)
    await noteContentShared({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
  await noteContentShared({ projectId });
  // Only a chat outside any known project (and the Orchestrator, whose
  // marks reach every chat) searches Personal Chats instead.
  if (
    projectId !== DEFAULT_COWORK_WORKSPACE_ID &&
    getWorkspaceType(projectId) === null
  )
    await noteContentShared({ projectId: DEFAULT_COWORK_WORKSPACE_ID });
}

export async function queryChatHistory(
  options: ChatHistoryToolScope & { query: string; limit: number },
): Promise<MemoryChatSearchResult> {
  // Its matches carry the project's chats' text into this one (CAN-10777).
  await noteChatHistoryRead(options);
  return queryCanopyToolChatHistory(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

export async function queryChatExcerpt(
  options: ChatHistoryToolScope & { matchId: string },
): Promise<MemoryChatExcerptResult> {
  await noteChatHistoryRead(options);
  return queryCanopyToolChatExcerpt(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

export async function searchChats(
  options: ChatHistoryToolScope & { query: string; limit: number },
): Promise<string> {
  // Its matches carry the project's chats' text into this one (CAN-10777).
  const refusal = await lineageRefusal(() => noteChatHistoryRead(options));
  if (refusal !== null) return refusal;
  return searchCanopyToolChats(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}

export async function readChatExcerpt(
  options: ChatHistoryToolScope & { matchId: string },
): Promise<string> {
  const refusal = await lineageRefusal(() => noteChatHistoryRead(options));
  if (refusal !== null) return refusal;
  return readCanopyToolChatExcerpt(
    activeAgentCoreOperations('memory'),
    DESKTOP_TOOL_CALLER,
    options,
  );
}
