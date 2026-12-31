import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { renderOwedHistory } from '@canopy/core-runtime/node/chat/owed-history';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { buildTabMetadataPatch } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_OWED_HISTORY_INSTRUCTION_DEFINITIONS,
  type CoreChatTurnOwedHistoryClearResult,
  type CoreChatTurnOwedHistoryRenderResult,
} from '@canopy/protocol/canopy-core';
import { getProviderForModel } from './chat-repository-port';
import { isTurnNotHeldError } from './chat-turn-frame-writer';
import type {
  DaemonChatMainHosted,
  HeldMainHostedTurn,
  MainHostedTurnKey,
} from './chat-turn-main-hosted';

export const DAEMON_CHAT_OWED_HISTORY_OPERATIONS = [
  'core.chat.turn.owedHistory.clear',
  'core.chat.turn.owedHistory.render',
] as const satisfies readonly (keyof typeof CORE_CHAT_OWED_HISTORY_INSTRUCTION_DEFINITIONS)[];

type StoredChat = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

function turnNotHeld(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.ingest.turnNotHeld',
    message: "The chat turn cannot read or settle the chat's history.",
    retry: { kind: 'never' },
  });
}

function liveChat(tabs: readonly StoredChat[], chatId: string): StoredChat {
  const tab = tabs.find((each) => each.id === chatId && each.kind !== 'file');
  if (!tab)
    throw new CanopyOperationError({
      kind: 'not_found',
      code: 'core.chat.ingest.chatNotFound',
      message: 'The chat does not exist.',
      retry: { kind: 'never' },
    });
  return tab;
}

export const chatProvider = (tab: StoredChat): string | undefined =>
  tab.providerType ?? (tab.model ? getProviderForModel(tab.model) : undefined);

export function owedHistorySettled(
  tab: StoredChat,
): Awaited<ReturnType<Parameters<ChatStateV2Repository['transactWith']>[1]>> {
  const { providerSwitchSeedPending: owed, ...next } = tab;
  void owed;
  return [
    {
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: buildTabMetadataPatch(tab, next),
    },
  ];
}

export function createOwedHistoryModule(options: {
  readonly mainHosted: DaemonChatMainHosted | undefined;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly requireWriter: () => void;
}): RuntimeModule {
  function heldTurn(
    { scope, chatId, turnRunId }: MainHostedTurnKey,
    userMessageId: string,
    context: CanopyHandlerContext,
  ): { run: HeldMainHostedTurn; assertHeld: () => void } {
    const lease = context.lease?.leaseId;
    if (
      !lease ||
      context.caller.interfaceKind !== 'desktop' ||
      !context.caller.grants.includes(CORE_CHAT_INGEST_GRANT)
    )
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'A desktop chat lease is required.',
        retry: { kind: 'never' },
      });
    options.requireWriter();
    const current = (): HeldMainHostedTurn | undefined =>
      options.mainHosted?.held({ scope, chatId, turnRunId }, lease);
    const run = current();
    if (!run || run.messageId !== userMessageId) throw turnNotHeld();
    return {
      run,
      assertHeld: (): void => {
        if (current() !== run || !run.writerRun.storageCurrent())
          throw turnNotHeld();
      },
    };
  }

  function inOrder<T>(
    { run, assertHeld }: ReturnType<typeof heldTurn>,
    work: (repository: ChatStateV2Repository) => Promise<T>,
  ): Promise<T> {
    return run.writerRun
      .ordered(async () => {
        assertHeld();
        const repository = options.getRepository();
        if (!repository) throw turnNotHeld();
        return work(repository);
      })
      .catch((error: unknown) => {
        throw isTurnNotHeldError(error) ? turnNotHeld() : error;
      });
  }

  return defineRuntimeModule({
    name: 'core.daemon.chat-owed-history',
    plane: 'core',
    definitions: {
      queries: {},
      streams: {},
      instructions: {
        'core.chat.turn.owedHistory.render':
          CORE_CHAT_OWED_HISTORY_INSTRUCTION_DEFINITIONS[
            'core.chat.turn.owedHistory.render'
          ],
        'core.chat.turn.owedHistory.clear':
          CORE_CHAT_OWED_HISTORY_INSTRUCTION_DEFINITIONS[
            'core.chat.turn.owedHistory.clear'
          ],
      },
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.chat.turn.owedHistory.render': async (
          { userMessageId, continuation, contextWindowTokens, ...key },
          context,
        ): Promise<CoreChatTurnOwedHistoryRenderResult> => {
          const { scope, chatId } = key;
          const held = heldTurn(key, userMessageId, context);
          const answer = await inOrder<CoreChatTurnOwedHistoryRenderResult>(
            held,
            async (repository) => {
              const { tabsFile } = await repository.getState(
                scope,
                { chatIds: [] },
                { initializeIfMissing: false },
              );
              const tab = liveChat(tabsFile.tabs, chatId);
              if (tab.providerSwitchSeedPending !== true)
                return { owed: false };
              const text = await renderOwedHistory(repository, scope, chatId, {
                ...(continuation === true ? {} : { without: userMessageId }),
                ...(contextWindowTokens === undefined
                  ? {}
                  : { contextWindowTokens }),
              });
              held.assertHeld();
              return {
                owed: true,
                text,
                ...(tab.executionHarness
                  ? { executionHarness: tab.executionHarness }
                  : {}),
              };
            },
          );
          return answer;
        },
        'core.chat.turn.owedHistory.clear': async (
          { userMessageId, providerType, executionHarness, _meta, ...key },
          context,
        ): Promise<CoreChatTurnOwedHistoryClearResult> => {
          const { scope, chatId, turnRunId } = key;
          const held = heldTurn(key, userMessageId, context);
          if (
            context.metadata.idempotencyKey !== undefined &&
            context.metadata.idempotencyKey !== _meta.idempotencyKey
          )
            throw canopyInvalidArgumentError(
              'The clear key does not match the request.',
            );
          context.markDispatched?.();
          let outcome: CoreChatTurnOwedHistoryClearResult['outcome'] =
            'already_clear';
          await inOrder(held, async (repository) => {
            await repository.transactWith(
              scope,
              (state, _revision, tx) => {
                const attempt = tx.turnLaunchAttempts?.forMessage(
                  chatId,
                  userMessageId,
                );
                if (
                  attempt?.state !== 'accepted' ||
                  attempt.claim?.host !== 'electron_main' ||
                  attempt.claim.turnRunId !== turnRunId
                )
                  throw turnNotHeld();
                const tab = liveChat(state.tabsFile.tabs, chatId);
                if (tab.providerSwitchSeedPending !== true) return [];
                if (
                  chatProvider(tab) !== providerType ||
                  tab.executionHarness !== executionHarness
                ) {
                  outcome = 'provider_changed';
                  return [];
                }
                outcome = 'cleared';
                return owedHistorySettled(tab);
              },
              {
                source: 'provider',
                mutationId: `owed-history-cleared:${turnRunId}`,
                chatIds: [chatId],
                beforePublish: held.assertHeld,
              },
            );
          });
          return { outcome };
        },
      },
    },
  });
}
