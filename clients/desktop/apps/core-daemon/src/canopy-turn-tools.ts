import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  createAnnotationPathProjection,
  type AnnotationFileRoot,
} from '@canopy/core-runtime/node/annotations';
import { resolveRecordedReviewStatePath } from '@canopy/core-runtime/node/git';
import { readWatcherOutputPreview } from '@canopy/core-runtime/node/initiated-work/watcher-output';
import {
  createPlanEngine,
  isStoredPlan,
} from '@canopy/core-runtime/node/plans';
import { createDaemonTrackedPlansPathResolver } from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import { readStoredReview } from '@canopy/core-runtime/node/review/daemon-review-reads';
import {
  worktreeIdForSavedReference,
  worktreeRowFor,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  toTrackedPlan,
  type TrackedPlanData,
} from '@canopy/core-runtime/plans';
import {
  getCanopyToolComments,
  isPlanThreadSubmitted,
  PLAN_COMMENT_HANDOFF_GRACE_MS,
  readFileAnnotationThreads,
  replyToFileAnnotationThread,
  respondToCanopyToolComment,
  REVIEW_THREADS_UNREAD,
  selectPlanThreads,
  selectReviewThreads,
  type CanopyToolCommentCaller,
  type CanopyToolCommentStores,
  type PlanThreadMatch,
  type PlanThreadsRead,
} from '@canopy/execution-engine/node/canopy-tools/comment-threads';
import type { CanopyToolExecutorRuntime } from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import { loadCanopyToolScriptOutput } from '@canopy/execution-engine/node/canopy-tools/script-output';
import {
  loadCanopyToolGitPreferences,
  readCanopyToolChatExcerpt,
  searchCanopyToolChats,
  type CanopyToolCallerHost,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import type {
  CanopyToolHostTools,
  CanopyToolKey,
} from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type {
  LedgerChatSettings,
  LedgerChatToolsSession,
} from '@canopy/execution-engine/node/ledger-tools/runtime';
import {
  ANNOTATION_GRANTS,
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  CONFIG_GRANTS,
  MEMORY_GRANTS,
  PLAN_GRANTS,
  REVIEW_ERROR_CODES,
  WORKER_SCRIPT_GRANTS,
  type ANNOTATION_INSTRUCTION_DEFINITIONS,
  type ANNOTATION_QUERY_DEFINITIONS,
  type CanopyInstructionDefinitionMap,
  type CanopyQueryDefinitionMap,
  type CORE_CONFIG_QUERY_DEFINITIONS,
  type CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  type CORE_MEMORY_QUERY_DEFINITIONS,
  type CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS,
  type WORKER_SCRIPT_QUERY_DEFINITIONS,
  type WorkerAgentBotTool,
} from '@canopy/protocol/canopy-core';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import type { DaemonClaudeDelegation } from './agent-claude-delegation';
import type {
  DaemonFileCommentsChange,
  DaemonPlanCommentsChange,
} from './agent-interface-requests';
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import type { ProjectTurnGate } from './project-turn-tools';
import {
  limitedToolOperations,
  type OperationRow,
} from './canopy-tool-operations';
import type {
  DaemonAppToolGrants,
  DaemonToolGrants,
} from './canopy-turn-interface-tools';
import {
  createDaemonChatLedgers,
  createDaemonWorkspaceReader,
} from './canopy-turn-ledger';

export { limitedToolOperations };

const CHAT_HISTORY_ROW: OperationRow = {
  'core.memory.chats.search': [MEMORY_GRANTS.read],
  'core.memory.chats.excerpt': [MEMORY_GRANTS.read],
};
const GIT_PREFERENCES_ROW: OperationRow = {
  'core.config.get': [CONFIG_GRANTS.read],
};
const SCRIPT_OUTPUT_ROW: OperationRow = {
  'worker.script.execution.get': [WORKER_SCRIPT_GRANTS.read],
};
export const ANNOTATION_ROW: OperationRow = {
  'core.annotation.thread.get': [ANNOTATION_GRANTS.read],
  'core.annotation.thread.list': [ANNOTATION_GRANTS.read],
  'core.annotation.thread.reply': [ANNOTATION_GRANTS.write],
};
const PLAN_COMMENT_ROW: OperationRow = {
  'core.plan.comments.save': [PLAN_GRANTS.write],
};

export interface DaemonToolTurn {
  readonly cwd: string;
  readonly messageId: string;
  readonly signal: AbortSignal;
  readonly turnRunId?: string;
}

export interface DaemonTurnToolSession {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly cwdRootId: string;
  readonly provider?:
    | 'claude'
    | 'codex'
    | 'antigravity'
    | 'copilot'
    | 'cursor'
    | 'opencode';
  readonly hidesSecrets?: true;
  readonly withoutSecretsFile?: true;
  readonly loadsMoreTools?: true;
  readonly supportsPreviewImages?: () => boolean;
  readonly active: () => boolean;
  readonly turn?: () => DaemonToolTurn | undefined;
  readonly delegation?: () => DaemonClaudeDelegation | undefined;
  readonly appToolGrants?: Pick<DaemonAppToolGrants, 'take' | 'stillHolds'>;
  readonly botToolGrants?: Pick<DaemonToolGrants<WorkerAgentBotTool>, 'take'>;
  readonly smallImages?: () => boolean;
  readonly limit?: ProjectTurnGate;
  readonly workMessages?: () => readonly string[];
}

export interface DaemonTurnLedgerTools {
  readonly planModeInstructions?: string;
  mayExpose(): boolean;
  open(options: {
    readonly readSettings: () => LedgerChatSettings;
  }): Promise<LedgerChatToolsSession | null>;
}

export interface DaemonTurnTools {
  readonly served: Set<CanopyToolKey>;
  readonly runtime: CanopyToolExecutorRuntime;
  readonly ledger: DaemonTurnLedgerTools;
}

export interface DaemonTurnToolPorts {
  readonly dataRoot: string;
  readonly dispatcher: () => CanopyDispatcher;
  readonly assertPreferencesReadable: () => Promise<void>;
  readonly annotationRoots: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<readonly AnnotationFileRoot[]>;
  readonly attachmentsRoot: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<string | null>;
  readonly fileCommentsChanged?: (change: DaemonFileCommentsChange) => void;
  readonly planCommentsChanged?: (change: DaemonPlanCommentsChange) => void;
  readonly announcesSharedPlans?: () => boolean;
  readonly planFile: (ref: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly planId: string;
  }) => Promise<string | null>;
  readonly ledger: {
    readonly onUnexpectedError?: (errorName: string) => void;
    readonly isFlagEnabled: () => boolean;
    readonly isRecordingEnabled: () => Promise<boolean>;
    readonly databaseMayExist: () => Promise<boolean>;
  };
}

const TURN_TOOL_KEYS: readonly CanopyToolKey[] = [
  'get_script_output',
  'get_git_preferences',
  'search_chats',
  'read_chat_excerpt',
  'get_file_comments',
  'respond_to_file_comment',
];

export type DaemonTurnToolChat = Pick<
  DaemonTurnToolSession,
  'projectId' | 'worktreeId' | 'cwdRootId' | 'provider' | 'loadsMoreTools'
>;

export function isCoworkTurnChat({
  projectId,
  worktreeId,
  cwdRootId,
}: DaemonTurnToolChat): boolean {
  return (
    cwdRootId === COWORK_WORKSPACE_FILE_ROOT_ID &&
    worktreeRowFor(projectId, worktreeId) === undefined
  );
}

export function daemonTurnToolKeys(
  chat: DaemonTurnToolChat,
): readonly CanopyToolKey[] {
  const { projectId, worktreeId } = chat;
  if (!isDaemonWorktreeScope({ workspaceId: projectId, worktreeId })) return [];
  return isCoworkTurnChat(chat)
    ? TURN_TOOL_KEYS.filter((key) => key !== 'get_git_preferences')
    : TURN_TOOL_KEYS;
}

const LEDGER_TOOL_KEYS: readonly CanopyToolKey[] = [
  'add_ledger_entry',
  'search_ledger_entries',
  'update_ledger_entry',
];

const PLAN_HANDOFF_POLL_MS = 100;

export const DAEMON_TURN_TOOL_BETWEEN_TURNS =
  "This tool works only while a turn of its chat runs. Use it again in the chat's next turn.";

export const DAEMON_TURN_DELEGATION_UNBOUND =
  'This delegation call names no tool use, so nothing was started.';

export const DAEMON_TURN_REVIEW_REPLY_UNAVAILABLE =
  "Replies to code review threads aren't available in this turn. Nothing was posted. Tell the person your reply instead.";

const READ_ONLY_SCOPE = 'This worktree is read-only.';

function unavailable(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    { kind: 'failed_precondition', message, retry: { kind: 'never' } },
    cause,
  );
}

export function daemonTurnDelegationTools({
  active,
  delegation,
}: Pick<DaemonTurnToolSession, 'active' | 'delegation'>):
  | CanopyToolHostTools
  | undefined {
  if (!delegation) return undefined;
  const known = new Set<string>();
  const now = (): DaemonClaudeDelegation | undefined =>
    active() ? delegation() : undefined;
  return {
    list: () =>
      (now()?.tools ?? []).map(({ name, description, inputSchema }) => {
        known.add(name);
        return { name, description, inputSchema };
      }),
    call: (name, rawArgs, { toolUseId, signal }) => {
      const current = now();
      const owned = current?.tools.some((tool) => tool.name === name) === true;
      if (!owned && !known.has(name)) return undefined;
      if (!owned || !current)
        return Promise.resolve({
          text: DAEMON_TURN_TOOL_BETWEEN_TURNS,
          isError: true,
        });
      if (toolUseId === undefined)
        return Promise.resolve({
          text: DAEMON_TURN_DELEGATION_UNBOUND,
          isError: true,
        });
      return current.call(
        name,
        rawArgs,
        toolUseId,
        signal ?? new AbortController().signal,
      );
    },
  };
}

export function createDaemonTurnTools(
  ports: DaemonTurnToolPorts,
  caller: CanopyToolCallerHost,
): (session: DaemonTurnToolSession) => DaemonTurnTools | undefined {
  const { dataRoot, dispatcher } = ports;
  const workspacesRoot = join(dataRoot, 'workspaces');
  const planEngine = createPlanEngine({
    statePath: createDaemonTrackedPlansPathResolver(dataRoot),
  });
  const reviewStatePath = (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }): Promise<string> =>
    resolveRecordedReviewStatePath(
      {
        dataRoot,
        authorityId: caller.authorityId,
        recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
      },
      scope,
    );
  const chatHistory = limitedToolOperations<
    typeof CORE_MEMORY_QUERY_DEFINITIONS,
    typeof CORE_MEMORY_INSTRUCTION_DEFINITIONS
  >(CHAT_HISTORY_ROW, dispatcher);
  const config = limitedToolOperations<
    typeof CORE_CONFIG_QUERY_DEFINITIONS,
    CanopyInstructionDefinitionMap
  >(GIT_PREFERENCES_ROW, dispatcher);
  const scripts = limitedToolOperations<
    typeof WORKER_SCRIPT_QUERY_DEFINITIONS,
    CanopyInstructionDefinitionMap
  >(SCRIPT_OUTPUT_ROW, dispatcher);
  const annotations = limitedToolOperations<
    typeof ANNOTATION_QUERY_DEFINITIONS,
    typeof ANNOTATION_INSTRUCTION_DEFINITIONS
  >(ANNOTATION_ROW, dispatcher);
  const planComments = limitedToolOperations<
    CanopyQueryDefinitionMap,
    typeof CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS
  >(PLAN_COMMENT_ROW, dispatcher);

  const commentCaller = (principalId: string): CanopyToolCommentCaller => ({
    principalId,
    clientInstanceId: caller.clientInstanceId,
    authorityId: caller.authorityId,
    interfaceKind: 'daemon',
  });

  const readWorkspace = createDaemonWorkspaceReader(dataRoot);
  const ledgers = createDaemonChatLedgers(ports, caller, readWorkspace);

  return (session) => {
    const { projectId, worktreeId, chatId, active } = session;
    const provider = session.provider ?? 'claude';
    if (!isDaemonWorktreeScope({ workspaceId: projectId, worktreeId }))
      return undefined;
    const scope = { projectId, worktreeId };
    const chat = { projectId, worktreeId, chatId };

    const inTurn = <Result>(
      run: () => Promise<Result>,
      holds: () => boolean = active,
    ): Promise<Result> =>
      holds()
        ? run()
        : Promise.reject(unavailable(DAEMON_TURN_TOOL_BETWEEN_TURNS));

    const tellApp = (notice: () => void): void => {
      try {
        notice();
      } catch {}
    };
    const sharedPlanAnnounced = (plan: TrackedPlanData | null): boolean =>
      plan?.share !== undefined &&
      plan.share.shareScope !== 'private' &&
      ports.announcesSharedPlans?.() === true;

    const readPlanThreads = async (
      threadId: string | undefined,
    ): Promise<PlanThreadsRead | null> => {
      if ((await readWorkspace(projectId)).type === 'cowork') return null;
      const { plans } = await planEngine.listWithSkipped(scope);
      return selectPlanThreads(
        plans.flatMap((stored) => {
          const plan = toTrackedPlan(stored);
          return plan ? [plan] : [];
        }),
        (plan) => ({
          projectId: plan.projectId,
          worktreeId: worktreeIdForSavedReference(
            plan.projectId,
            plan.worktreeId,
          ),
          planId: plan.id,
          title: plan.title,
          latestRevisionNumber: plan.latestRevisionNumber,
          content: plan.content,
        }),
        threadId,
      );
    };

    const awaitPlanSubmission = async (
      { owner, thread }: PlanThreadMatch,
      holds: () => boolean,
    ): Promise<boolean> => {
      const until = performance.now() + PLAN_COMMENT_HANDOFF_GRACE_MS;
      for (;;) {
        const read = await readPlanThreads(thread.id).catch(() => null);
        if (!holds()) return false;
        if (!read?.ok || read.mode !== 'single') return false;
        if (read.owner.planId !== owner.planId) return false;
        if (isPlanThreadSubmitted(read.thread)) return true;
        if (performance.now() >= until) return false;
        await delay(PLAN_HANDOFF_POLL_MS);
      }
    };

    const storesFor = (holds: () => boolean): CanopyToolCommentStores => ({
      readFileThreads: async (threadId) =>
        readFileAnnotationThreads(
          annotations,
          commentCaller('desktop-file-comment-tools'),
          createAnnotationPathProjection(
            scope,
            await ports.annotationRoots(scope),
          ),
          scope,
          threadId,
        ),
      readReviewThreads: async (threadId) => {
        try {
          return selectReviewThreads(
            await readStoredReview(scope, reviewStatePath),
            threadId,
          );
        } catch (error) {
          if (
            error instanceof CanopyOperationError &&
            error.payload.code === REVIEW_ERROR_CODES.DAMAGED_STATE
          )
            return { ok: false, unread: true, error: REVIEW_THREADS_UNREAD };
          throw error;
        }
      },
      readPlanThreads,
      awaitPlanSubmission: (match) => awaitPlanSubmission(match, holds),
      planFile: ({ planId }) =>
        ports.planFile({ ...scope, planId }).catch(() => null),
      replyToFileThread: async (request) => {
        const reply = await inTurn(
          () =>
            replyToFileAnnotationThread(
              annotations,
              commentCaller('desktop-file-comment-tools'),
              { ...request, ...scope },
              READ_ONLY_SCOPE,
            ),
          holds,
        );
        if (!reply.ok)
          return { ok: false, resolved: false, error: reply.error };
        tellApp(() =>
          ports.fileCommentsChanged?.({ ...scope, file: reply.document.file }),
        );
        return { ok: true, resolved: reply.resolved };
      },
      replyToReviewThread: () =>
        Promise.resolve({
          ok: false,
          error: DAEMON_TURN_REVIEW_REPLY_UNAVAILABLE,
        }),
      replyToPlanThread: async (owner, { threadId, body, resolve }) => {
        let saved: TrackedPlanData | null = null;
        const save = async (): Promise<string> => {
          const { outcome, plan } = await planComments.instruction(
            'core.plan.comments.save',
            {
              scope,
              planId: owner.planId,
              reply: {
                threadId,
                comment: {
                  id: randomUUID(),
                  author: 'agent',
                  body,
                  createdAt: new Date().toISOString(),
                  staged: false,
                },
                ...(resolve && { resolve: true }),
                requireSubmitted: true,
              },
            },
            {
              caller: {
                ...commentCaller('desktop-plan-comment-tools'),
                grants: [PLAN_GRANTS.write],
              },
              metadata: { idempotencyKey: randomUUID() },
            },
          );
          saved = isStoredPlan(plan) ? toTrackedPlan(plan) : null;
          return outcome;
        };
        let outcome = await inTurn(save, holds);
        if (outcome === 'not-submitted') {
          const read = await readPlanThreads(threadId);
          if (
            read?.ok &&
            read.mode === 'single' &&
            (await awaitPlanSubmission(read, holds))
          )
            outcome = await inTurn(save, holds);
        }
        switch (outcome) {
          case 'applied':
            tellApp(() => {
              if (!sharedPlanAnnounced(saved))
                ports.planCommentsChanged?.({ ...scope, planId: owner.planId });
            });
            return { ok: true };
          case 'plan-missing':
            return { ok: false, error: 'Plan not found.' };
          case 'not-submitted':
            return {
              ok: false,
              error: 'Comment thread has not been submitted.',
            };
          default:
            return { ok: false, error: 'Comment thread not found.' };
        }
      },
    });

    const storesOfThisTurn = (): CanopyToolCommentStores => {
      const turn = session.turn?.();
      return storesFor(() => active() && session.turn?.() === turn);
    };

    const served = new Set<CanopyToolKey>(daemonTurnToolKeys(session));

    const runtime: CanopyToolExecutorRuntime = {
      loadScriptOutput: (request) =>
        inTurn(async () => {
          const { type, repos } = await readWorkspace(projectId);
          return loadCanopyToolScriptOutput(
            scripts,
            caller,
            { type, repos: () => Promise.resolve(repos) },
            { ...request, ...scope },
          );
        }),
      readWatcherOutput: (scriptId, maxLines) =>
        inTurn(async () => {
          const live = await ports.attachmentsRoot(scope);
          if (live === null)
            throw unavailable("This worktree's saved output can't be found.");
          return readWatcherOutputPreview(
            {
              live,
              archived: join(
                workspacesRoot,
                projectId,
                'archived-containers',
                worktreeId,
                'attachments',
              ),
            },
            scriptId,
            maxLines,
          );
        }),
      loadGitPreferences: (request) =>
        inTurn(async () => {
          await ports.assertPreferencesReadable();
          return loadCanopyToolGitPreferences(config, caller, request);
        }),
      searchChats: (request) =>
        inTurn(() =>
          searchCanopyToolChats(chatHistory, caller, { ...request, ...chat }),
        ),
      readChatExcerpt: (request) =>
        inTurn(() =>
          readCanopyToolChatExcerpt(chatHistory, caller, {
            ...request,
            ...chat,
          }),
        ),
      getFileComments: (request) =>
        inTurn(() => getCanopyToolComments(storesOfThisTurn(), request)),
      respondToFileComment: (request) =>
        inTurn(() => respondToCanopyToolComment(storesOfThisTurn(), request)),
    };

    const offerLedger = (tools: LedgerChatToolsSession | null): void => {
      for (const key of LEDGER_TOOL_KEYS)
        if (tools) served.add(key);
        else served.delete(key);
      runtime.ledgerRuntime = tools
        ? {
            execute: (
              key,
              rawArgs,
              invocation,
            ): ReturnType<LedgerChatToolsSession['execute']> =>
              inTurn(() => tools.execute(key, rawArgs, invocation)),
          }
        : undefined;
    };

    const ledger: DaemonTurnLedgerTools = {
      mayExpose: () => ports.ledger.isFlagEnabled(),
      async open({ readSettings }) {
        offerLedger(null);
        if (provider === 'copilot') return null;
        try {
          const tools = await ledgers.open({
            chat: { ...chat, cwdRootId: session.cwdRootId },
            harness: provider,
            readSettings,
          });
          offerLedger(tools);
          return tools;
        } catch {
          return null;
        }
      },
    };

    return { served, runtime, ledger };
  };
}
