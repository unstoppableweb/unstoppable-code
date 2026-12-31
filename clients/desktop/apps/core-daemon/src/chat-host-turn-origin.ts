import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { isAutomationRunInput } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { retainedTerminalInput } from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_TERMINAL_PROMPT_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TURN_ORIGIN_QUERY_DEFINITIONS,
  type CanopySchemaOutput,
  type CoreChatTerminalInputGetParamsSchema,
  type CoreChatTerminalInputGetResultSchema,
  type CoreChatTerminalPromptObserveParamsSchema,
  type CoreChatTerminalPromptObserveResultSchema,
  type CoreChatTurnOriginGetParamsSchema,
  type CoreChatTurnOriginGetResultSchema,
} from '@canopy/protocol/canopy-core';
import { assertScopeServed } from './chat-host-lifecycle';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';

export const DAEMON_CHAT_TURN_ORIGIN_MODULE = 'core.daemon.chat-turn-origin';

export const DAEMON_CHAT_TURN_ORIGIN_OPERATIONS = [
  'core.chat.terminalInput.get',
  'core.chat.terminalPrompt.observe',
  'core.chat.turnOrigin.get',
] as const;

type OriginParams = CanopySchemaOutput<
  typeof CoreChatTurnOriginGetParamsSchema
>;
type OriginResult = CanopySchemaOutput<
  typeof CoreChatTurnOriginGetResultSchema
>;
type InputParams = CanopySchemaOutput<
  typeof CoreChatTerminalInputGetParamsSchema
>;
type InputResult = CanopySchemaOutput<
  typeof CoreChatTerminalInputGetResultSchema
>;
type PromptParams = CanopySchemaOutput<
  typeof CoreChatTerminalPromptObserveParamsSchema
>;
type PromptResult = CanopySchemaOutput<
  typeof CoreChatTerminalPromptObserveResultSchema
>;
type Repository = Pick<
  ChatStateV2Repository,
  'getState' | 'getDiagnostics' | 'transactWith'
>;

export function terminalPromptObserveKey(
  params: Pick<PromptParams, 'chatId' | 'promptId'>,
): string {
  return `terminal-prompt:${params.chatId}:${params.promptId}`;
}

function chatUnknown(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'The chat was not found in this scope.',
    retry: { kind: 'never' },
  });
}

export interface DaemonChatTurnOriginModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly getRepository: () => Repository | undefined;
  readonly confine?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<void>;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

export function createDaemonChatTurnOriginModule(
  options: DaemonChatTurnOriginModuleOptions,
): RuntimeModule {
  const confine =
    options.confine ??
    ((scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }): Promise<void> =>
      assertDerivedChatStorageConfined(options.dataRoot, scope));

  const admitted = async <T>(
    { scope, chatId }: OriginParams,
    context: CanopyHandlerContext,
    run: (repository: Repository) => Promise<T>,
  ): Promise<T> => {
    if (
      !evaluateStorageWrite('chat_storage_v2', 'daemon', options.ownership)
        .allowed
    )
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The daemon does not own chat storage under the current ownership rows.',
        details: { reason: 'ownership', namespace: 'chat_storage_v2' },
        retry: { kind: 'never' },
      });
    if (context.caller.interfaceKind !== 'desktop')
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: "Only this computer reads a chat turn's origin.",
        retry: { kind: 'never' },
      });
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    if (!isValidId(chatId))
      throw canopyInvalidArgumentError('Invalid chat identifier.');
    assertScopeServed(scope);
    const repository = options.getRepository();
    if (!repository)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The chat host has not started.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    try {
      await confine({
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      const answer = await run(repository);
      const [damage] = repository.getDiagnostics(scope);
      if (damage) throw new Error(damage.message);
      return answer;
    } catch (error) {
      return translateChatReadError(error, 'list');
    }
  };

  const get = (
    params: OriginParams,
    context: CanopyHandlerContext,
  ): Promise<OriginResult> =>
    admitted(params, context, async (repository) => {
      const state = await repository.getState(
        params.scope,
        { chatIds: [], queuedInputOriginsFor: params.chatId },
        { initializeIfMissing: false },
      );
      const tabs = [
        ...state.tabsFile.tabs,
        ...state.archivesFile.archived.map(({ tab }) => tab),
      ].filter(({ id }) => id === params.chatId);
      if (tabs.length === 0) throw chatUnknown();
      if (tabs.some(({ remoteTurnLatch }) => remoteTurnLatch !== undefined))
        return { remote: true };
      const waits =
        state.runtimeByChatId[params.chatId]?.queuedMessages?.some(
          ({ request }) => request.remoteInput === true,
        ) === true;
      return waits ? { remote: true, waitingOnly: true } : { remote: false };
    });

  const terminalInput = (
    params: InputParams,
    context: CanopyHandlerContext,
  ): Promise<InputResult> =>
    admitted(params, context, async (repository) => {
      const state = await repository.getState(
        params.scope,
        { chatIds: [params.chatId] },
        { initializeIfMissing: false },
      );
      const tab = state.tabsFile.tabs.find(({ id }) => id === params.chatId);
      if (!tab) throw chatUnknown();
      const input = retainedTerminalInput(tab, params.inputId);
      return {
        input: input
          ? {
              remote: input.remoteInput === true,
              nativeAutomation:
                input.nativeAutomationRunInputId === params.inputId,
              automationRun: isAutomationRunInput(input),
              agentSender: input.agentSenderProvenance !== undefined,
              turnSource: input.turnSource ?? 'agent',
            }
          : null,
      };
    });

  const observePrompt = async (
    params: PromptParams,
    context: CanopyHandlerContext,
  ): Promise<PromptResult> => {
    const { scope, chatId, promptId, remote, startsTurn } = params;
    if (params._meta.idempotencyKey !== terminalPromptObserveKey(params))
      throw canopyInvalidArgumentError(
        'The idempotency key does not match the prompt.',
      );
    return admitted(params, context, async (repository) => {
      let found = true;
      await repository.transactWith(
        scope,
        (current) => {
          found = current.tabsFile.tabs.some(({ id }) => id === chatId);
          return [];
        },
        {
          source: 'provider',
          mutationId: params._meta.idempotencyKey,
          chatIds: [chatId],
          terminalPrompt: { chatId, promptId, remote, startsTurn },
        },
      );
      if (!found) throw chatUnknown();
      return { observed: true };
    });
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_TURN_ORIGIN_MODULE,
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.terminalInput.get':
          CORE_CHAT_TURN_ORIGIN_QUERY_DEFINITIONS[
            'core.chat.terminalInput.get'
          ],
        'core.chat.turnOrigin.get':
          CORE_CHAT_TURN_ORIGIN_QUERY_DEFINITIONS['core.chat.turnOrigin.get'],
      },
      instructions: {
        'core.chat.terminalPrompt.observe':
          CORE_CHAT_TERMINAL_PROMPT_INSTRUCTION_DEFINITIONS[
            'core.chat.terminalPrompt.observe'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.terminalInput.get': terminalInput,
        'core.chat.turnOrigin.get': get,
      },
      instructions: { 'core.chat.terminalPrompt.observe': observePrompt },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
