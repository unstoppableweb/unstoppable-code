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
  readonly workspaceId?: string;
  readonly taskChatExternalId: string | null;
  readonly externalId: string;
  readonly openingPrompt: string;
  readonly title?: string;
  readonly model?: {
    readonly id: string;
    readonly thinkingLevel?: ThinkingLevel;
  };
  readonly lineage: WebAgentLineage;
}

export interface WebPostedTurn {
  readonly delivery: 'submitted' | 'queued';
  readonly messageId?: string;
  readonly turnId?: string;
}

export type WebWriteTookEffect = () => void;

export interface WebAgentBackend {
  workspace(host: WebAgentActionHost): Promise<WebAgentWorkspace>;
  listTasks(
    host: WebAgentActionHost,
    page: { pageSize: number; cursor?: string },
  ): Promise<{ items: readonly WebAgentTask[]; nextCursor: string | null }>;
  countTasks?(host: WebAgentActionHost): Promise<number>;
  countTaskChats?(
    host: WebAgentActionHost,
    taskId: string,
    retentionStates: readonly ('retained' | 'archived')[],
  ): Promise<number>;
  getTask(
    host: WebAgentActionHost,
    taskId: string,
  ): Promise<WebAgentTask | null>;
  listChats(
    host: WebAgentActionHost,
    taskId: string,
    page: { pageSize: number; cursor?: string },
  ): Promise<{ items: readonly WebAgentChat[]; nextCursor: string | null }>;
  findChat(
    host: WebAgentActionHost,
    chatId: string,
  ): Promise<WebAgentChat | null>;
  lastResponse(
    host: WebAgentActionHost,
    chatId: string,
  ): Promise<string | null>;
  createChat(
    host: WebAgentActionHost,
    input: WebAgentCreateChatInput,
    tookEffect: WebWriteTookEffect,
  ): Promise<{ chatId: string; taskId: string; modelId?: string | null }>;
  postMessage(
    host: WebAgentActionHost,
    input: {
      chatId: string;
      text: string;
      hiddenContext?: readonly CloudHiddenContextItem[];
      fromCallingChat?: true;
      clientRequestId: string;
      retryUncertain?: boolean;
    },
    tookEffect: WebWriteTookEffect,
  ): Promise<WebPostedTurn>;
  listModels(host: WebAgentActionHost): Promise<AgentModelList>;
  forkChat(
    host: WebAgentActionHost,
    input: { forkClaimId: string; lineage: WebAgentLineage },
    tookEffect: WebWriteTookEffect,
  ): Promise<{ chatId: string; taskId: string }>;
  stopTurns(
    host: WebAgentActionHost,
    input: { chatId: string; cancelQueued: boolean; idempotencyKey: string },
  ): Promise<{ interrupted: boolean; cancelledQueued: number }>;
  archiveChat(
    host: WebAgentActionHost,
    chatId: string,
  ): Promise<{ archived: boolean }>;
}

const UNTITLED_TASK = 'Untitled task';

export type KeepReservation = (
  host: WebAgentActionHost,
  idempotencyKey: string,
) => Promise<void>;

export interface WebPostOutcomes {
  wasUnknown(
    host: WebAgentActionHost,
    idempotencyKey: string,
  ): Promise<boolean>;
}

export const UNRECORDED_POST_OUTCOMES: WebPostOutcomes = {
  wasUnknown: () => Promise.resolve(false),
};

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

export async function createThenFinish<C, T>(write: {
  host: WebAgentActionHost;
  idempotencyKey: string;
  keepReservation: KeepReservation;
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
