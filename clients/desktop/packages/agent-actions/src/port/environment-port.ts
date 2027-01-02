import type {
  CanopyInstructionName,
  CanopyQueryHandler,
  CanopyQueryName,
  CanopyQueryParams,
  CanopyQueryResult,
  PlaneQualifiedName,
} from '@canopy/protocol/canopy-core';
import type {
  AgentExecutionHarness,
  ModelCatalogOption,
} from '@canopy/protocol/models';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { AgentActionErrorCode } from '../response';
import type { AgentChatCreatePlacement } from '../surface/capabilities';
import type { AgentActionCall } from '../surface/family';

export const AGENT_PORT_QUERY_NAMES = [
  'core.workspace.get',
  'core.worktree.list',
  'core.worktree.get',
  'core.chat.list',
] as const satisfies readonly CanopyQueryName[];

export type AgentPortQueryName = (typeof AGENT_PORT_QUERY_NAMES)[number];

export type AgentChatState =
  CanopyQueryResult<'core.chat.list'>['items'][number]['state'];

export interface AgentWorkspaceScope {
  workspaceId: string;
}

export interface AgentWorktreeScope extends AgentWorkspaceScope {
  worktreeId: string;
}

export interface AgentChatDetail {
  chatId: string;
  workspaceId: string;
  worktreeId: string | null;
  title: string;
  state: AgentChatState;
  modelId: string | null;
  lastResponse?: string;
  messageable?: boolean;
  unmessageableReason?: string;
}

export interface AgentGetChatInput {
  scope: AgentWorkspaceScope;
  chatId: string;
}

export interface AgentStartChatInput {
  scope: AgentWorktreeScope;
  placement: AgentChatCreatePlacement;
  model?: {
    id: string;
    thinkingLevel?: ThinkingLevel;
    executionHarness?: AgentExecutionHarness;
  };
  title?: string;
  message: { text: string };
  lineage: { parentChatId: string; depth: number };
  idempotencyKey: string;
  beforeFirstMessage?: (target: AgentStartedChat) => Promise<void>;
}

export interface AgentStartedChat {
  chatId: string;
  worktreeId: string;
}

export interface AgentStartChatReceipt {
  chatId: string;
  worktreeId: string;
  delivery: 'submitted' | 'queued_for_setup';
}

export interface AgentPostMessageInput {
  scope: AgentWorktreeScope;
  chatId: string;
  text: string;
  idempotencyKey: string;
}

export interface AgentPostMessageReceipt {
  chatId: string;
  delivery: 'submitted' | 'queued';
}

export interface AgentModelList {
  models: readonly ModelCatalogOption[];
  defaultModelId: string | null;
}

export interface AgentEnvironmentPort<H> {
  query<N extends AgentPortQueryName>(
    name: N,
    params: CanopyQueryParams<N>,
    call: AgentActionCall<H>,
  ): Promise<CanopyQueryResult<N>>;
  getChat(
    input: AgentGetChatInput,
    call: AgentActionCall<H>,
  ): Promise<AgentChatDetail | null>;
  startChat(
    input: AgentStartChatInput,
    call: AgentActionCall<H>,
  ): Promise<AgentStartChatReceipt>;
  postMessage(
    input: AgentPostMessageInput,
    call: AgentActionCall<H>,
  ): Promise<AgentPostMessageReceipt>;
  listModels(
    input: { scope: AgentWorktreeScope },
    call: AgentActionCall<H>,
  ): Promise<AgentModelList>;
  callerDepth(call: AgentActionCall<H>): Promise<number>;
  unmessageableChatIds?(
    input: { scope: AgentWorktreeScope; chatIds: readonly string[] },
    call: AgentActionCall<H>,
  ): Promise<readonly string[]>;
}

export class AgentPortError extends Error {
  readonly code: AgentActionErrorCode;
  readonly retryable: boolean;

  constructor(code: AgentActionErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'AgentPortError';
    this.code = code;
    this.retryable = retryable;
  }
}

export function isUnknownWriteOutcome(error: unknown): boolean {
  return (
    error instanceof AgentPortError &&
    error.retryable &&
    (error.code === 'timeout' || error.code === 'surface_unavailable')
  );
}

type AgentComposedOperation = CanopyQueryName | CanopyInstructionName;

export interface AgentPortComposition {
  composes: readonly AgentComposedOperation[];
  planned: readonly PlaneQualifiedName[];
}

export const AGENT_PORT_COMPOSITIONS = {
  getChat: {
    composes: ['core.chat.list', 'core.chat.transcript.page'],
    planned: [],
  },
  startChat: {
    composes: ['core.chat.create', 'core.chat.message.send'],
    planned: [],
  },
  postMessage: {
    composes: ['core.chat.message.send'],
    planned: [],
  },
  listModels: {
    composes: [],
    planned: [],
  },
  forkChat: {
    composes: ['core.chat.fork', 'core.chat.message.send'],
    planned: [],
  },
} as const satisfies Record<string, AgentPortComposition>;

export type AgentPortQueryHandlers<Context> = {
  [N in AgentPortQueryName]: CanopyQueryHandler<N, Context>;
};

export function portQueriesFromHandlerMap<H, Context>(
  handlers: AgentPortQueryHandlers<Context>,
  context: (call: AgentActionCall<H>) => Context,
): AgentEnvironmentPort<H>['query'] {
  return async (name, params, call) => handlers[name](params, context(call));
}
