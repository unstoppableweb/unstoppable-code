import {
  AgentPortError,
  isUnknownWriteOutcome,
  portQueriesFromHandlerMap,
  type AgentChatDetail,
  type AgentChatState,
  type AgentEnvironmentPort,
  type AgentModelList,
  type AgentPortQueryHandlers,
  type AgentPostMessageReceipt,
  type AgentStartChatReceipt,
} from '@canopy/agent-actions';
import type {
  CanopyQueryResult,
  CoreWorktree,
} from '@canopy/protocol/canopy-core';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { CloudHiddenContextItem } from '@/lib/cloud/cloud-hidden-context';
import {
  agentActionUuid,
  webAgentTurnRequestId,
  type WebAgentActionCall,
  type WebAgentActionHost,
} from './host-context';

/** A cloud task: a chat without a parent task, and the tabs it holds. */
export interface WebAgentTask {
  readonly taskId: string;
  readonly title: string | null;
  readonly createdAt: Date;
  readonly archived: boolean;
}

export interface WebAgentChat {
  readonly chatId: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly title: string | null;
  readonly state: AgentChatState;
  readonly modelId: string | null;
  readonly createdAt: Date;
}

export interface WebAgentWorkspace {
  readonly name: string;
  readonly kind: 'git' | 'cowork';
  readonly repositories: readonly {
    readonly repoId: string;
    readonly remoteUrl: string;
    readonly defaultBranch: string | null;
  }[];
}

export interface WebAgentLineage {
  readonly parentChatId: string;
  readonly depth: number;
}

export interface WebAgentCreateChatInput {
  /**
   * The owner's project the chat is created in; the calling chat's when
   * absent. The projects family names another of the owner's projects.
   */
  readonly workspaceId?: string;
  /** Null starts a new task. */
  readonly taskChatExternalId: string | null;
  readonly externalId: string;
  /**
   * The opening prompt, which names an untitled chat. The chat is created
   * without it; the port submits it with `postMessage` once the chat is set
   * up.
   */
  readonly openingPrompt: string;
  readonly title?: string;
  readonly model?: {
    readonly id: string;
    readonly thinkingLevel?: ThinkingLevel;
  };
  readonly lineage: WebAgentLineage;
}

/** A turn Core accepted: its delivery, and its ids when known. */
export interface WebPostedTurn {
  readonly delivery: 'submitted' | 'queued';
  /** The user message Core stored for the turn. */
  readonly messageId?: string;
  /** The conversation turn (protocol v2 chats only). */
  readonly turnId?: string;
}

/**
 * Called by a backend write once it has taken effect (the chat or fork
 * exists, or Core accepted the turn), before anything after it can fail.
 */
export type WebWriteTookEffect = () => void;

/**
 * The cloud reads and writes the agent surface composes, as the owner of
 * the calling chat. Every read is limited to that owner's chats; the port
 * scopes them to the calling chat's workspace. A write calls its
 * `tookEffect` once what it does exists, so the port reports any later
 * failure of it as an unknown outcome.
 */
export interface WebAgentBackend {
  /** The calling chat's workspace, without settings or host paths. */
  workspace(host: WebAgentActionHost): Promise<WebAgentWorkspace>;
  /**
   * One page of the calling chat's workspace's live tasks, oldest first.
   * Archived tasks are left out before the page is cut; `cursor` is the
   * opaque `nextCursor` of the previous page.
   */
  listTasks(
    host: WebAgentActionHost,
    page: { pageSize: number; cursor?: string },
  ): Promise<{ items: readonly WebAgentTask[]; nextCursor: string | null }>;
  /** How many live tasks the calling chat's workspace has; projects.* totals. */
  countTasks?(host: WebAgentActionHost): Promise<number>;
  /** How many chats a task of the calling chat's workspace has in these states. */
  countTaskChats?(
    host: WebAgentActionHost,
    taskId: string,
    retentionStates: readonly ('retained' | 'archived')[],
  ): Promise<number>;
  /** One task of the calling chat's workspace, archived or not. */
  getTask(
    host: WebAgentActionHost,
    taskId: string,
  ): Promise<WebAgentTask | null>;
  /**
   * One page of the chats of a task in the calling chat's workspace, oldest
   * first, archived ones included (`chat.list` drops them unless asked).
   * `cursor` is the opaque `nextCursor` of the previous page.
   */
  listChats(
    host: WebAgentActionHost,
    taskId: string,
    page: { pageSize: number; cursor?: string },
  ): Promise<{ items: readonly WebAgentChat[]; nextCursor: string | null }>;
  /** Any chat the owner can see, in any of their workspaces. */
  findChat(
    host: WebAgentActionHost,
    chatId: string,
  ): Promise<WebAgentChat | null>;
  lastResponse(
    host: WebAgentActionHost,
    chatId: string,
  ): Promise<string | null>;
  /** `modelId` is the model stored on the chat, when the backend knows it. */
  createChat(
    host: WebAgentActionHost,
    input: WebAgentCreateChatInput,
    tookEffect: WebWriteTookEffect,
  ): Promise<{ chatId: string; taskId: string; modelId?: string | null }>;
  /**
   * Post a turn under `clientRequestId`. `retryUncertain` says an earlier
   * post under the same id failed with an unknown outcome, so the message
   * services recover the turn Core may already have accepted; a first
   * attempt never sets it. The result names the user message and turn Core
   * accepted, when the chat's services report them.
   */
  postMessage(
    host: WebAgentActionHost,
    input: {
      chatId: string;
      text: string;
      /** Context only the model sees, beside the visible `text`. */
      hiddenContext?: readonly CloudHiddenContextItem[];
      /**
       * The calling chat sends this turn as itself, so it is recorded as
       * the turn's sender. The backend reads the sender from the trusted
       * host, never from the action's payload.
       */
      fromCallingChat?: true;
      clientRequestId: string;
      retryUncertain?: boolean;
    },
    tookEffect: WebWriteTookEffect,
  ): Promise<WebPostedTurn>;
  listModels(host: WebAgentActionHost): Promise<AgentModelList>;
  /** Fork the calling chat; the fork starts a new task. */
  forkChat(
    host: WebAgentActionHost,
    input: { forkClaimId: string; lineage: WebAgentLineage },
    tookEffect: WebWriteTookEffect,
  ): Promise<{ chatId: string; taskId: string }>;
  /**
   * Stop a chat of the calling chat's workspace as its owner, recorded as
   * the agent's stop: with `cancelQueued`, first the turns queued in it,
   * then its running turn. `idempotencyKey` keys each queued turn's cancel.
   */
  stopTurns(
    host: WebAgentActionHost,
    input: { chatId: string; cancelQueued: boolean; idempotencyKey: string },
  ): Promise<{ interrupted: boolean; cancelledQueued: number }>;
  /**
   * Archive a chat of the calling chat's workspace as the owner's own
   * archive does; false when it already was archived.
   */
  archiveChat(
    host: WebAgentActionHost,
    chatId: string,
  ): Promise<{ archived: boolean }>;
}

const UNTITLED_TASK = 'Untitled task';

/** Commits the limits reservation the call's idempotency key holds. */
export type KeepReservation = (
  host: WebAgentActionHost,
  idempotencyKey: string,
) => Promise<void>;

/**
 * Whether an earlier attempt of a write may have happened (its key is
 * uncertain), by the write's idempotency key, so the write's post asks to
 * recover the turn Core may have accepted.
 */
export interface WebPostOutcomes {
  wasUnknown(
    host: WebAgentActionHost,
    idempotencyKey: string,
  ): Promise<boolean>;
}

/** No record, for hosts whose writes are not retried across attempts. */
export const UNRECORDED_POST_OUTCOMES: WebPostOutcomes = {
  wasUnknown: () => Promise.resolve(false),
};

/**
 * Runs one backend write. A failure before the write calls `tookEffect` is
 * its own; one after it comes from a write that happened, so it is
 * reported by `afterEffect` as an unknown outcome
 * ({@link isUnknownWriteOutcome}): the reservation keeps counting, the
 * receipt keeps the request, and a retry with the same key reaches what
 * the write did instead of doing it again.
 */
async function untilEffect<T>(
  write: (tookEffect: WebWriteTookEffect) => Promise<T>,
  afterEffect: (error: unknown) => AgentPortError,
): Promise<T> {
  let tookEffect = false;
  try {
    return await write(() => {
      tookEffect = true;
    });
  } catch (error) {
    throw tookEffect ? afterEffect(error) : error;
  }
}

/** A failure after Core accepted a write's turn. */
function unknownAfterPost(error: unknown): AgentPortError {
  if (error instanceof AgentPortError && isUnknownWriteOutcome(error)) {
    return error;
  }
  const reason = error instanceof AgentPortError ? ` (${error.message})` : '';
  return new AgentPortError(
    'surface_unavailable',
    `The message was delivered, but confirming it failed${reason}. Retry the same call to confirm it.`,
    true,
  );
}

/**
 * Post a write's turn under its request id. When an earlier attempt of the
 * same write may have happened (the receipts hold its key as uncertain),
 * this is a recovery (`retryUncertain`), as the chat composer retries an
 * uncertain send; a first attempt never sets it. Once Core accepted the
 * turn, any failure is an unknown outcome.
 */
export async function postWriteTurn(
  backend: WebAgentBackend,
  outcomes: WebPostOutcomes,
  host: WebAgentActionHost,
  idempotencyKey: string,
  input: {
    chatId: string;
    text: string;
    hiddenContext?: readonly CloudHiddenContextItem[];
    fromCallingChat?: true;
  },
): Promise<WebPostedTurn> {
  const retryUncertain = await outcomes.wasUnknown(host, idempotencyKey);
  return untilEffect(
    (tookEffect) =>
      backend.postMessage(
        host,
        {
          ...input,
          clientRequestId: webAgentTurnRequestId(host.user.id, idempotencyKey),
          ...(retryUncertain ? { retryUncertain: true } : {}),
        },
        tookEffect,
      ),
    unknownAfterPost,
  );
}

/**
 * The error a write answers once what it created exists. The write took
 * its effect, so every later failure is an unknown outcome
 * ({@link isUnknownWriteOutcome}): its reservation keeps counting, its
 * receipt keeps the request, and a retry with the same key reaches what was
 * created and finishes it. A failure whose own outcome is unknown keeps its
 * code.
 */
function unknownAfterCreate(error: unknown, created: string): AgentPortError {
  if (error instanceof AgentPortError && isUnknownWriteOutcome(error)) {
    return new AgentPortError(
      error.code,
      `The ${created} was started, but finishing it did not complete; its instruction may have been delivered. Retry the same call to make sure.`,
      true,
    );
  }
  const reason = error instanceof AgentPortError ? ` (${error.message})` : '';
  return new AgentPortError(
    'surface_unavailable',
    `The ${created} was started, but finishing it failed${reason}. Retry the same call to finish it.`,
    true,
  );
}

/**
 * A write that persists a chat or fork, then finishes it. From the moment
 * `create` reports that what it creates exists, every failure is reported
 * by {@link unknownAfterCreate}: one before `create` returns, as `creating`,
 * and, once it returns and the call's reservation is committed, one of the
 * commit or of `finish`. So nothing after the effect can release the
 * reservation or abandon the receipt.
 */
export async function createThenFinish<C, T>(write: {
  host: WebAgentActionHost;
  idempotencyKey: string;
  keepReservation: KeepReservation;
  /** What `create` makes, for a failure before it returns. */
  creating: string;
  create(tookEffect: WebWriteTookEffect): Promise<C>;
  describe(created: C): string;
  finish(created: C): Promise<T>;
}): Promise<T> {
  const created = await untilEffect(
    (tookEffect) => write.create(tookEffect),
    (error) => unknownAfterCreate(error, write.creating),
  );
  try {
    await write.keepReservation(write.host, write.idempotencyKey);
    return await write.finish(created);
  } catch (error) {
    throw unknownAfterCreate(error, write.describe(created));
  }
}

const DEFAULT_PAGE_SIZE = 100;

function coreWorktree(workspaceId: string, task: WebAgentTask): CoreWorktree {
  return {
    worktreeId: task.taskId,
    workspaceId,
    name: task.title?.trim() || UNTITLED_TASK,
    state: task.archived ? 'archived' : 'ready',
    baseBranch: null,
    branch: task.taskId,
    createdAt: task.createdAt.toISOString(),
  };
}

function hostOf(context: WebAgentActionCall): WebAgentActionHost {
  return context.host;
}

function notFound(kind: string, id: string): AgentPortError {
  return new AgentPortError('not_found', `${kind} ${id} was not found.`);
}

/**
 * The registered `core.*` reads over cloud tasks and chats, shaped as the
 * protocol handler map a web-core dispatcher will later take unchanged.
 */
export function createWebQueryHandlers(
  backend: WebAgentBackend,
): AgentPortQueryHandlers<WebAgentActionCall> {
  return {
    'core.workspace.get': async (
      params,
      call,
    ): Promise<CanopyQueryResult<'core.workspace.get'>> => {
      const host = hostOf(call);
      if (params.workspaceId !== host.scope.workspaceId) {
        throw notFound('Project', params.workspaceId);
      }
      const workspace = await backend.workspace(host);
      return {
        workspaceId: host.scope.workspaceId,
        name: workspace.name,
        kind: workspace.kind,
        repositorySources: workspace.repositories.map((repository) => ({
          repoId: repository.repoId,
          remoteUrl: repository.remoteUrl,
          ...(repository.defaultBranch === null
            ? {}
            : { defaultBranch: repository.defaultBranch }),
        })),
        settings: {},
      };
    },
    'core.worktree.list': async (
      params,
      call,
    ): Promise<CanopyQueryResult<'core.worktree.list'>> => {
      const host = hostOf(call);
      const workspaceId = params.scope?.workspaceId ?? host.scope.workspaceId;
      if (workspaceId !== host.scope.workspaceId) {
        return { items: [], nextCursor: null };
      }
      const paged = await backend.listTasks(host, {
        pageSize: params.pageSize ?? DEFAULT_PAGE_SIZE,
        ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
      });
      return {
        items: paged.items.map((task) => coreWorktree(workspaceId, task)),
        nextCursor: paged.nextCursor,
      };
    },
    'core.worktree.get': async (
      params,
      call,
    ): Promise<CanopyQueryResult<'core.worktree.get'>> => {
      const host = hostOf(call);
      const task = await backend.getTask(host, params.worktreeId);
      if (!task) throw notFound('Worktree', params.worktreeId);
      return coreWorktree(host.scope.workspaceId, task);
    },
    'core.chat.list': async (
      params,
      call,
    ): Promise<CanopyQueryResult<'core.chat.list'>> => {
      const host = hostOf(call);
      if (params.scope.workspaceId !== host.scope.workspaceId) {
        return { items: [], nextCursor: null };
      }
      const paged = await backend.listChats(host, params.scope.worktreeId, {
        pageSize: params.pageSize ?? DEFAULT_PAGE_SIZE,
        ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
      });
      return {
        items: paged.items.map((chat) => ({
          chatId: chat.chatId,
          workspaceId: chat.workspaceId,
          worktreeId: chat.taskId,
          title: chat.title ?? '',
          state: chat.state,
          revision: 0,
          modelId: chat.modelId,
          createdAt: chat.createdAt.toISOString(),
        })),
        nextCursor: paged.nextCursor,
      };
    },
  };
}

/**
 * The cloud environment port. A worktree is a task; `chat.create` in the
 * current placement opens a tab in the calling chat's task, and
 * `new_worktree` starts a new task. Writes are idempotent through ids
 * derived from the action's idempotency key.
 *
 * A started chat stays counted once it exists: `keepReservation` commits
 * the call's limits reservation as soon as the chat is created. If the
 * create fails after the chat exists, or that commit, arming its watchers,
 * or submitting its prompt then fails, the call answers an unknown outcome
 * and a retry with the same key finds that chat again and resumes delivery
 * under the same request id. A message Core accepted is the same: a later
 * failure of its post is an unknown outcome the retry recovers.
 */
export function createWebEnvironmentPort(
  backend: WebAgentBackend,
  keepReservation: KeepReservation = (): Promise<void> => Promise.resolve(),
  postOutcomes: WebPostOutcomes = UNRECORDED_POST_OUTCOMES,
): AgentEnvironmentPort<WebAgentActionHost> {
  return {
    query: portQueriesFromHandlerMap<WebAgentActionHost, WebAgentActionCall>(
      createWebQueryHandlers(backend),
      (call) => call,
    ),
    getChat: async (input, call): Promise<AgentChatDetail | null> => {
      const chat = await backend.findChat(call.host, input.chatId);
      if (!chat) return null;
      const lastResponse =
        chat.workspaceId === input.scope.workspaceId
          ? await backend.lastResponse(call.host, chat.chatId)
          : null;
      return {
        chatId: chat.chatId,
        workspaceId: chat.workspaceId,
        worktreeId: chat.taskId,
        title: chat.title ?? '',
        state: chat.state,
        modelId: chat.modelId,
        ...(lastResponse === null ? {} : { lastResponse }),
      };
    },
    startChat: (input, call): Promise<AgentStartChatReceipt> => {
      const userKey = `${String(call.host.user.id)}:${input.idempotencyKey}`;
      // Create, then arm, then submit: the opening prompt goes out only
      // after the new chat's watchers exist, so a fast first turn cannot
      // finish before them. Both writes are keyed by the call, so a retry
      // reaches the same chat and submits the prompt at most once.
      const externalId = agentActionUuid(`chat:${userKey}`);
      return createThenFinish({
        host: call.host,
        idempotencyKey: input.idempotencyKey,
        keepReservation,
        creating: `chat ${externalId}`,
        create: (tookEffect) =>
          backend.createChat(
            call.host,
            {
              taskChatExternalId:
                input.placement === 'current' ? input.scope.worktreeId : null,
              externalId,
              openingPrompt: input.message.text,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.model === undefined ? {} : { model: input.model }),
              lineage: input.lineage,
            },
            tookEffect,
          ),
        describe: (created) => `chat ${created.chatId}`,
        finish: async (created): Promise<AgentStartChatReceipt> => {
          const target = { chatId: created.chatId, worktreeId: created.taskId };
          await input.beforeFirstMessage?.(target);
          await postWriteTurn(
            backend,
            postOutcomes,
            call.host,
            input.idempotencyKey,
            {
              chatId: created.chatId,
              text: input.message.text,
              fromCallingChat: true,
            },
          );
          // A new chat has no turn to queue behind.
          return { ...target, delivery: 'submitted' };
        },
      });
    },
    postMessage: async (input, call): Promise<AgentPostMessageReceipt> => {
      const receipt = await postWriteTurn(
        backend,
        postOutcomes,
        call.host,
        input.idempotencyKey,
        { chatId: input.chatId, text: input.text, fromCallingChat: true },
      );
      return { chatId: input.chatId, delivery: receipt.delivery };
    },
    listModels: (_input, call) => backend.listModels(call.host),
    callerDepth: (call) => Promise.resolve(call.host.agentSpawnDepth),
  };
}
