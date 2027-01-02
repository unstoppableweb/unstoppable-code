import {
  mayOpenWorkflowScope,
  serveWorkflowScopes,
  workflowScopeOpen,
} from './chat-host-workflow-scopes';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatQueueService } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { StoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_RESET_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_RETRY_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TRANSIENT_RETRY_CANCEL_RESUME_REVISION,
  CORE_CHAT_RETRY_QUERY_DEFINITIONS,
  CORE_CHAT_SESSION_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SESSION_QUERY_DEFINITIONS,
  type CoreChatActiveSession,
  type CoreChatContextUsage,
  type CoreChatQueueKeptWork,
  type CoreChatTransientRetryEntry,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import {
  createDaemonChatResetHandler,
  type DaemonChatResetCheckoutsSeam,
} from './chat-host-reset';
import { underOwnWorktreeId } from './chat-host-queue';
import type { DaemonChatRunningTurnReader } from './chat-host-running-turn';
import type { DaemonChatTurnRun } from './chat-turn-launch';

export const DAEMON_CHAT_SESSION_OPERATIONS = [
  'core.chat.resetToPoint',
  'core.chat.session.contextUsage.get',
  'core.chat.session.destroy',
  'core.chat.sessions.active.list',
  'core.chat.transientRetry.cancel',
  'core.chat.transientRetry.snapshot.get',
] as const;

export const DAEMON_CHAT_SESSION_MODULE = 'core.daemon.chat-sessions';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
export type DaemonChatSessionTarget = ScopeKey & { readonly chatId: string };
type ContextUsage = CoreChatContextUsage;

export interface DaemonChatLiveSessions {
  readonly listActiveSessions?: (scope: ScopeKey) => Promise<{
    readonly activeChatIds: readonly string[];
    readonly sessions: readonly object[];
  }>;
  readonly getContextUsage?: (
    target: DaemonChatSessionTarget,
  ) => Promise<unknown>;
  readonly unconfirmedUnderWay?: (target: DaemonChatSessionTarget) => boolean;
  readonly launching?: (attemptRef: string) => boolean;
  readonly keptWorkChats?: (
    scope: ScopeKey,
  ) => readonly CoreChatQueueKeptWork[];
  readonly keptWorkRefusesClose?: (
    target: DaemonChatSessionTarget,
    autoArchive: boolean,
  ) => boolean;
  readonly destroySession?: (
    target: DaemonChatSessionTarget,
  ) => Promise<{ readonly destroyed: boolean }>;
  readonly clearLiveApprovalMode?: (target: DaemonChatSessionTarget) => unknown;
  readonly syncModel?: (request: {
    readonly target: DaemonChatSessionTarget;
    readonly model: string | null;
    readonly providerType: string;
  }) => Promise<void>;
  readonly setLiveApprovalMode?: (request: {
    readonly target: DaemonChatSessionTarget;
    readonly approvalMode: string;
    readonly lowering?: true;
    readonly changeSettled?: Promise<void>;
    readonly committed?: true;
  }) => Promise<void>;
  readonly confirmLaunchedApproval?: (run: DaemonChatTurnRun) => Promise<void>;
  readonly syncSettings?: (request: {
    readonly target: DaemonChatSessionTarget;
    readonly fields: readonly string[];
  }) => Promise<void>;
}

export interface DaemonChatTransientRetries {
  readonly snapshot: () => readonly CoreChatTransientRetryEntry[];
  readonly stopDispatched?: (
    target: DaemonChatSessionTarget,
    expectedUserMessageId: string | undefined,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  readonly cancel?: (
    target: DaemonChatSessionTarget & { readonly reason: string },
  ) => boolean | Promise<boolean>;
}

export type DaemonChatStopPressed = (
  target: DaemonChatSessionTarget,
  userMessageId: string | undefined,
) => void;

export interface DaemonChatSessionModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly getQueue: () => ChatQueueService | undefined;
  readonly liveSessions?: DaemonChatLiveSessions;
  readonly transientRetry?: DaemonChatTransientRetries;
  readonly runningTurn?: DaemonChatRunningTurnReader;
  readonly resumes?: Pick<StoppedTurnResumeService, 'availableOffer'>;
  readonly noteStopPressed?: DaemonChatStopPressed;
  readonly getRepository?: () => ChatStateV2Repository | undefined;
  readonly resetCheckouts?: DaemonChatResetCheckoutsSeam;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

const CHAT_NAMESPACES = ['chat_storage_v2', 'chat_storage_manifests'] as const;

export function daemonChatExecutionUncomposed(
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'execution_uncomposed' },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

function denied(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    retry: { kind: 'never' },
  });
}

export function isDaemonWorkflowChatScope(scope: ScopeKey): boolean {
  const worktree = scope.worktreeId.toLowerCase();
  return (
    scope.projectId.toLowerCase() === PIPELINE_EDITOR_PROJECT_ID ||
    [scope.worktreeId, worktree].some(
      (value) =>
        isWorkflowAssistantScopeId(value) ||
        isLegacyWorkflowArchiveScopeId(value),
    )
  );
}

const pick = <T extends object>(
  source: object,
  keys: readonly string[],
  check: (value: unknown) => boolean,
): Partial<T> =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const value = (source as Record<string, unknown>)[key];
      return check(value) ? [[key, value]] : [];
    }),
  ) as Partial<T>;

const isString = (value: unknown): boolean => typeof value === 'string';
const isNumber = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isPlain = (value: unknown): boolean =>
  value !== undefined && JSON.stringify(value) !== undefined;

function portableSession(session: object): CoreChatActiveSession | null {
  const fields = {
    ...pick<CoreChatActiveSession>(
      session,
      ['chatId', 'providerType', 'executionHarness', 'model', 'lastEventType'],
      isString,
    ),
    ...pick<CoreChatActiveSession>(
      session,
      [
        'createdAt',
        'lastActivityAt',
        'turnStartedAt',
        'turnElapsedMs',
        'turnCount',
        'pendingMessageCount',
        'activeBackgroundTaskCount',
      ],
      isNumber,
    ),
    ...pick<CoreChatActiveSession>(
      session,
      ['settingApplication', 'turnSettings'],
      isPlain,
    ),
  };
  const turnActive = (session as { turnActive?: unknown }).turnActive;
  if (
    typeof fields.chatId !== 'string' ||
    !isValidId(fields.chatId) ||
    typeof fields.providerType !== 'string'
  )
    return null;
  return {
    ...fields,
    turnActive: turnActive === true,
  } as CoreChatActiveSession;
}

function portableUsage(usage: unknown): ContextUsage | null {
  if (typeof usage !== 'object' || usage === null) return null;
  const { categories, totalTokens, maxTokens, percentage } = usage as Record<
    string,
    unknown
  >;
  if (
    !Array.isArray(categories) ||
    ![totalTokens, maxTokens, percentage].every(isNumber)
  )
    return null;
  return {
    categories: categories.flatMap((entry: unknown) => {
      const { name, tokens, kind } = (entry ?? {}) as Record<string, unknown>;
      return typeof name === 'string' &&
        isNumber(tokens) &&
        ['used', 'free', 'buffer', 'deferred'].includes(kind as string)
        ? [{ name, tokens, kind } as ContextUsage['categories'][number]]
        : [];
    }),
    totalTokens,
    maxTokens,
    percentage,
  } as ContextUsage;
}

function portableRetry(
  entry: CoreChatTransientRetryEntry,
): CoreChatTransientRetryEntry {
  const { projectId, worktreeId, chatId, state } = entry;
  return {
    projectId,
    worktreeId,
    chatId,
    state: {
      provider: state.provider,
      active: state.active,
      attempt: state.attempt,
      maxAttempts: state.maxAttempts,
      nextRetryAt: state.nextRetryAt,
      exhausted: state.exhausted,
    },
  };
}

const RETRY_SNAPSHOT = 'core.chat.transientRetry.snapshot.get';
const RETRY_CANCEL = 'core.chat.transientRetry.cancel';

export function serveWorkflowRetries(module: RuntimeModule): RuntimeModule {
  const { queries, instructions } = module.handlers;
  const opened = serveWorkflowScopes(module, 'managed').handlers;
  return {
    ...module,
    handlers: {
      ...module.handlers,
      queries: {
        ...queries,
        [RETRY_SNAPSHOT]: opened.queries[RETRY_SNAPSHOT],
      },
      instructions: {
        ...instructions,
        [RETRY_CANCEL]: opened.instructions[RETRY_CANCEL],
      },
    },
  };
}

export function createDaemonChatSessionModule(
  options: DaemonChatSessionModuleOptions,
): RuntimeModule {
  const live = options.liveSessions ?? {};

  const scopeOf = (wire: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }): ScopeKey => {
    const scope = { projectId: wire.workspaceId, worktreeId: wire.worktreeId };
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    if (isDaemonWorkflowChatScope(scope) && !workflowScopeOpen(scope))
      throw denied('Workflow assistant chats are not managed here.');
    return scope;
  };

  const confine = async (
    wire: { readonly workspaceId: string; readonly worktreeId: string },
    chatId?: string,
  ): Promise<ScopeKey> => {
    if (chatId !== undefined && !isValidId(chatId))
      throw canopyInvalidArgumentError('Invalid chat identifier.');
    const scope = scopeOf(wire);
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, wire);
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    return scope;
  };

  const admitWrite = async (
    params: {
      readonly scope: { workspaceId: string; worktreeId: string };
      readonly chatId: string;
    },
    context: CanopyHandlerContext,
  ): Promise<DaemonChatSessionTarget> => {
    for (const namespace of CHAT_NAMESPACES)
      if (!evaluateStorageWrite(namespace, 'daemon', options.ownership).allowed)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'The daemon does not own chat storage under the current ownership rows.',
          details: { reason: 'ownership', namespace },
          retry: { kind: 'never' },
        });
    if (context.caller.interfaceKind !== 'desktop')
      throw denied('Only this computer can control its chat sessions.');
    if (
      params.scope.workspaceId.toLowerCase() ===
      SHARED_CONTAINER_VIEWER_PROJECT_ID
    )
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.scopeReadOnly',
        message: 'This chat is read-only.',
        retry: { kind: 'never' },
      });
    const scope = await confine(params.scope, params.chatId);
    return { ...scope, chatId: params.chatId };
  };

  const unavailable = (message: string): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'unavailable',
      message,
      retry: { kind: 'same_request', delayMs: 1_000 },
    });

  const liveCall = async <T>(
    call: () => Promise<T>,
    message: string,
  ): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw unavailable(message);
    }
  };

  const cancelRetry = async (
    target: DaemonChatSessionTarget,
    reason: string,
  ): Promise<boolean> =>
    (await options.transientRetry?.cancel?.({ ...target, reason })) === true;

  const reset = createDaemonChatResetHandler({
    getRepository: () => options.getRepository?.(),
    liveSessions: live,
    ...(options.resetCheckouts && { checkouts: options.resetCheckouts }),
    cancelRetry,
    uncomposed: daemonChatExecutionUncomposed,
    ...(options.now && { now: options.now }),
    ...(options.onError && { onError: options.onError }),
  });

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_SESSION_MODULE,
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.sessions.active.list':
          CORE_CHAT_SESSION_QUERY_DEFINITIONS['core.chat.sessions.active.list'],
        'core.chat.session.contextUsage.get':
          CORE_CHAT_SESSION_QUERY_DEFINITIONS[
            'core.chat.session.contextUsage.get'
          ],
        'core.chat.transientRetry.snapshot.get':
          CORE_CHAT_RETRY_QUERY_DEFINITIONS[
            'core.chat.transientRetry.snapshot.get'
          ],
      },
      instructions: {
        'core.chat.session.destroy':
          CORE_CHAT_SESSION_INSTRUCTION_DEFINITIONS[
            'core.chat.session.destroy'
          ],
        'core.chat.transientRetry.cancel':
          CORE_CHAT_RETRY_INSTRUCTION_DEFINITIONS[
            'core.chat.transientRetry.cancel'
          ],
        'core.chat.resetToPoint':
          CORE_CHAT_RESET_INSTRUCTION_DEFINITIONS['core.chat.resetToPoint'],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.sessions.active.list': async (params) => {
          const scope = await confine(params.scope);
          const list = live.listActiveSessions;
          if (!list)
            throw daemonChatExecutionUncomposed(
              'Live chat sessions are not composed on this daemon.',
            );
          const found = await liveCall(
            () => list(scope),
            'Live chat sessions are unavailable.',
          );
          return {
            activeChatIds: found.activeChatIds.filter(isValidId),
            sessions: found.sessions.flatMap((session) => {
              const portable = portableSession(session);
              return portable ? [portable] : [];
            }),
          };
        },
        'core.chat.session.contextUsage.get': async (params) => {
          const scope = await confine(params.scope, params.chatId);
          const read = live.getContextUsage;
          if (!read)
            throw daemonChatExecutionUncomposed(
              'Live chat sessions are not composed on this daemon.',
            );
          const usage = await liveCall(
            () => read({ ...scope, chatId: params.chatId }),
            "This chat's context usage is unavailable.",
          );
          return { usage: portableUsage(usage) };
        },
        'core.chat.transientRetry.snapshot.get': (params, context) =>
          Promise.resolve().then(() => {
            const scope = params.scope && scopeOf(params.scope);
            const { grants } = context.caller;
            const entries = (options.transientRetry?.snapshot() ?? []).filter(
              (entry) =>
                (!isDaemonWorkflowChatScope(entry) ||
                  mayOpenWorkflowScope(entry, grants)) &&
                (!scope ||
                  (entry.projectId === scope.projectId &&
                    entry.worktreeId === scope.worktreeId)),
            );
            return { entries: entries.map(portableRetry) };
          }),
      },
      instructions: {
        'core.chat.session.destroy': async (params, context) => {
          const target = await admitWrite(params, context);
          const destroy = live.destroySession;
          if (!destroy)
            throw daemonChatExecutionUncomposed(
              'Live chat sessions are not composed on this daemon.',
            );
          await cancelRetry(target, 'destroy-session');
          const { destroyed } = await liveCall(async () => {
            await live.clearLiveApprovalMode?.(target);
            return destroy(target);
          }, 'The chat session could not be closed.');
          options
            .getQueue()
            ?.onTurnTerminal(underOwnWorktreeId(target), 'cancelled');
          return { destroyed: destroyed === true };
        },
        'core.chat.transientRetry.cancel': async (params, context) => {
          const target = await admitWrite(params, context);
          if (!params.stop)
            return { cancelled: await cancelRetry(target, 'banner-dismiss') };
          if (!context.caller.grants.includes('core.chat.write'))
            throw denied('A chat write grant is required to stop a turn.');
          const expected = params.stop.expectedUserMessageId;
          if (expected !== undefined && !isValidId(expected))
            throw canopyInvalidArgumentError(
              'Invalid retry message identifier.',
            );
          options.noteStopPressed?.(target, expected);
          const running = await liveCall(
            () =>
              options.runningTurn?.(target, expected) ??
              Promise.resolve(undefined),
            'The running chat turn is unavailable.',
          );
          try {
            if (expected === undefined) await cancelRetry(target, 'stop');
            const cancelled = await options.transientRetry?.stopDispatched?.(
              target,
              expected,
              context,
            );
            const answer = (
              stopped: boolean,
            ): {
              cancelled: boolean;
              resumableTurn?: { userMessageId: string };
            } =>
              stopped &&
              params.revision ===
                CORE_CHAT_TRANSIENT_RETRY_CANCEL_RESUME_REVISION &&
              running !== undefined &&
              options.resumes?.availableOffer(target) === running.messageId
                ? {
                    cancelled: true,
                    resumableTurn: { userMessageId: running.messageId },
                  }
                : { cancelled: stopped };
            if (cancelled === true || !running)
              return answer(cancelled === true);
            const stopped = await liveCall(
              () => running.stop(context),
              'The running chat turn could not be stopped.',
            );
            if (stopped) await cancelRetry(target, 'stop');
            return answer(stopped);
          } finally {
            running?.release();
          }
        },
        'core.chat.resetToPoint': async (params, context) =>
          reset(params, await admitWrite(params, context), context),
      },
      streams: {},
    },
    schemaRevisions: {
      'core.chat.transientRetry.cancel':
        CORE_CHAT_TRANSIENT_RETRY_CANCEL_RESUME_REVISION,
    },
  });
  return options.admit ? options.admit(built) : built;
}
