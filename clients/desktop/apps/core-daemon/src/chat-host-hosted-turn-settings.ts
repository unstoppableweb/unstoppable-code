import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { owedHistoryNeedsBothSides } from '@canopy/core-runtime/node/agent/tools-on-turns';
import {
  owesPointInTimeFork,
  projectHostedTurnSettings,
} from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import { renderOwedHistory } from '@canopy/core-runtime/node/chat/owed-history';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CanopyJsonValueSchema,
  CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION,
  CORE_CHAT_HOSTED_TURN_MESSAGES_MAX_BYTES,
  CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS,
  CORE_CHAT_TERMINAL_DELIVERIES_LIMIT,
  type CanopyJsonValue,
  type CoreChatTerminalPlanDelivery,
  type CoreChatHostedTurnSettingsGetResult,
} from '@canopy/protocol/canopy-core';
import {
  TERMINAL_PLAN_NOT_SENT,
  TERMINAL_PLAN_MAY_HAVE_BEEN_SENT,
} from './chat-host-terminal-plan';
import {
  admitChatReadScope,
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import type { ClaudeSetupCheck } from './claude-setup-check';
import type { CoworkSecretsCheck } from './cowork-turn-left-in-app';
import { sentCoworkTurnHostWithSetup } from './chat-turn-dispatch-match';
import { namesReadableOwner } from './chat-work-context';
import type { DaemonCopilotTurnAvailability } from './copilot-turn-availability';

const coworkSecretsUnchecked: CoworkSecretsCheck = () => Promise.resolve(false);

export const DAEMON_CHAT_HOSTED_TURN_OPERATIONS = [
  'core.chat.hostedTurnSettings.get',
] as const;

export interface DaemonChatHostedTurnSettingsModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly dataRoot: string;
  readonly claudeSetupNeedsMain?: ClaudeSetupCheck | undefined;
  readonly appServesCoworkCopilot?: (() => boolean) | undefined;
  readonly coworkSecretsPass?: CoworkSecretsCheck | undefined;
  readonly canLimitWholeTurn?: (() => boolean) | undefined;
  readonly holdsMainHostedTurn: (
    scope: { readonly projectId: string; readonly worktreeId: string },
    chatId: string,
  ) => boolean;
  readonly copilotTurn?: DaemonCopilotTurnAvailability;
}

type StoredChat = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

interface FoundChat {
  readonly open?: StoredChat | undefined;
  readonly archived?: StoredChat | undefined;
}

async function readChat(
  repository: ChatStateV2Repository,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  chatId: string,
  includeArchived: boolean,
): Promise<FoundChat> {
  const isAskedChat = (tab: StoredChat): boolean =>
    tab.id === chatId && (tab.kind ?? 'chat') === 'chat';
  const read = async (
    selection: Parameters<ChatStateV2Repository['getState']>[1],
  ): Promise<FoundChat> => {
    const { tabsFile, archivesFile } = await repository.getState(
      { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
      selection,
      { initializeIfMissing: false },
    );
    const open = tabsFile.tabs.find(isAskedChat);
    return open || !includeArchived
      ? { open }
      : {
          archived: archivesFile.archived.find((e) => isAskedChat(e.tab))?.tab,
        };
  };
  const found = await read({ chatIds: [] });
  return found.open && owesPointInTimeFork(found.open)
    ? read({ chatIds: [chatId], fullTranscript: true })
    : found;
}

type FileTabAnswer = NonNullable<
  CoreChatHostedTurnSettingsGetResult['fileTab']
>;

async function readFileTab(
  repository: ChatStateV2Repository,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  tabId: string,
): Promise<FileTabAnswer | null> {
  const { tabsFile } = await repository.getState(
    { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
    { chatIds: [] },
    { initializeIfMissing: false },
  );
  const tab = tabsFile.tabs.find(
    ({ id, kind }) => id === tabId && kind === 'file',
  );
  if (!tab) return null;
  const comparison = CanopyJsonValueSchema.safeParse(tab.fileDiffContext);
  return {
    ...(tab.filePath !== undefined && { filePath: tab.filePath }),
    ...(tab.fileViewMode && { fileViewMode: tab.fileViewMode }),
    ...(tab.fileDiffContext !== undefined &&
      comparison.success && { fileDiffContext: comparison.data }),
  };
}

async function owedHistoryUnreadable(
  repository: ChatStateV2Repository,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  tab: StoredChat,
): Promise<boolean> {
  if (tab.providerSwitchSeedPending !== true) return false;
  return renderOwedHistory(
    repository,
    { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
    tab.id,
  ).then(
    () => false,
    () => true,
  );
}

function appKeepsOwedHistory(
  tab: StoredChat | undefined,
  {
    agent,
    leavesOwedHistory,
  }: { readonly agent: string | null; readonly leavesOwedHistory?: true },
): boolean {
  return (
    tab?.providerSwitchSeedPending === true &&
    leavesOwedHistory !== true &&
    owedHistoryNeedsBothSides(agent ?? tab.executionHarness ?? tab.providerType)
  );
}

class MessagesTooLargeError extends Error {}

async function storedMessages(
  repository: ChatStateV2Repository,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  fullOutputs: boolean,
  throughMessageId: string | undefined,
): Promise<CanopyJsonValue> {
  try {
    return await repository.consumeTranscript(
      scope,
      chatId,
      fullOutputs,
      async (rows) => {
        const messages: CanopyJsonValue[] = [];
        let bytes = 2;
        for await (const row of rows) {
          const text = JSON.stringify(row);
          bytes += Buffer.byteLength(text, 'utf8') + 1;
          if (bytes > CORE_CHAT_HOSTED_TURN_MESSAGES_MAX_BYTES)
            throw new MessagesTooLargeError();
          messages.push(JSON.parse(text) as CanopyJsonValue);
          if (row.id === throughMessageId) break;
        }
        return messages;
      },
      { excludeCommittedActiveEchoes: true },
    );
  } catch (error) {
    if (error instanceof MessagesTooLargeError) return null;
    throw error;
  }
}

function terminalWarnings(tab: StoredChat): CoreChatTerminalPlanDelivery[] {
  const warnings: CoreChatTerminalPlanDelivery[] = [];
  const rows = tab.inputDelivery?.rows ?? [];
  for (
    let i = rows.length - 1;
    i >= 0 && warnings.length < CORE_CHAT_TERMINAL_DELIVERIES_LIMIT;
    i--
  ) {
    const row = rows[i];
    if (!row?.terminalPlan || !row.id || row.id.length > 512) continue;
    if (row.state === 'cancelled')
      warnings.push({
        messageId: row.id,
        state: 'cancelled',
        reason: TERMINAL_PLAN_NOT_SENT,
      });
    else if (
      row.state === 'uncertain' ||
      row.reason === TERMINAL_PLAN_MAY_HAVE_BEEN_SENT
    )
      warnings.push({
        messageId: row.id,
        state: 'uncertain',
        reason: TERMINAL_PLAN_MAY_HAVE_BEEN_SENT,
      });
  }
  return warnings.reverse();
}

function assertDesktopPeer(context: CanopyHandlerContext): void {
  if (!isDesktopPeerCaller(context.caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: "Only the launching desktop reads a chat's turn settings.",
      retry: { kind: 'never' },
    });
}

export function createDaemonChatHostedTurnSettingsModule(
  options: DaemonChatHostedTurnSettingsModuleOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.daemon.chat-hosted-turn-settings',
    plane: 'core',
    schemaRevisions: {
      'core.chat.hostedTurnSettings.get':
        CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION,
    },
    definitions: {
      queries: {
        'core.chat.hostedTurnSettings.get':
          CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS[
            'core.chat.hostedTurnSettings.get'
          ],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.hostedTurnSettings.get': async (
          {
            scope,
            chatId,
            fileTab,
            includeTerminalPlanDeliveries,
            includeBillingChoice,
            includeForkToolResults,
            checkPersonalTurn,
            includeMessages,
            coworkTurn,
            checkCopilotTurn,
            includeArchived,
          },
          context,
        ): Promise<CoreChatHostedTurnSettingsGetResult> => {
          assertDesktopPeer(context);
          admitChatReadScope(scope, context.caller);
          const chatScope = {
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
          };
          if (
            includeMessages &&
            !options.holdsMainHostedTurn(chatScope, chatId)
          )
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Only a turn this desktop runs reads its messages.',
              retry: { kind: 'never' },
            });
          const repository = options.getRepository();
          if (!repository)
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon chat state host is not ready.',
              retry: { kind: 'never' },
            });
          try {
            await assertDerivedChatStorageConfined(options.dataRoot, scope);
            if (fileTab)
              return {
                chat: null,
                fileTab: await readFileTab(repository, scope, chatId),
              };
            const { open: tab, archived } = await readChat(
              repository,
              scope,
              chatId,
              includeArchived === true,
            );
            if (archived)
              return {
                chat: {
                  archived: true,
                  ...projectHostedTurnSettings(archived, {
                    includeBillingChoice: includeBillingChoice === true,
                    includeForkToolResults: includeForkToolResults === true,
                  }),
                },
              };
            const host = {
              ...(coworkTurn && {
                coworkTurnHost: appKeepsOwedHistory(tab, coworkTurn)
                  ? ('main' as const)
                  : await sentCoworkTurnHostWithSetup(
                      options.claudeSetupNeedsMain,
                      { scope: chatScope, chatId },
                      tab,
                      coworkTurn.agent,
                      coworkTurn,
                      {
                        canLimitWholeTurn: options.canLimitWholeTurn,
                        secretsPass:
                          options.coworkSecretsPass ?? coworkSecretsUnchecked,
                        appServesCoworkCopilot: options.appServesCoworkCopilot,
                      },
                    ),
              }),
              ...(checkCopilotTurn && {
                copilotTurn: (await options.copilotTurn?.(scope, tab)) ?? {
                  kind: 'unavailable' as const,
                  reasons: ['runner_not_ready' as const],
                },
              }),
            };
            if (!tab) return { chat: null, ...host };
            return {
              ...host,
              chat: {
                ...(checkPersonalTurn && {
                  personalTurn: namesReadableOwner(tab.executionContext),
                }),
                ...projectHostedTurnSettings(tab, {
                  includeBillingChoice: includeBillingChoice === true,
                  includeForkToolResults: includeForkToolResults === true,
                  owedHistoryUnreadable: await owedHistoryUnreadable(
                    repository,
                    scope,
                    tab,
                  ),
                }),
                ...(includeTerminalPlanDeliveries && {
                  terminalPlanDeliveries: terminalWarnings(tab),
                }),
                ...(includeMessages && {
                  messages: await storedMessages(
                    repository,
                    chatScope,
                    chatId,
                    includeMessages === 'full',
                    includeMessages === 'copied'
                      ? tab.forkedFrom?.atMessageId
                      : undefined,
                  ),
                }),
              },
            };
          } catch (error) {
            return translateChatReadError(error, 'list');
          }
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
