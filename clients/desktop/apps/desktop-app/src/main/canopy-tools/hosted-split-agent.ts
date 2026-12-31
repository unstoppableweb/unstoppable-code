import { randomUUID } from 'node:crypto';
import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  isTerminalBackedInterfaceMode,
  resolvePersistedChatExecutionHarness,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatSendMessageRequest,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  readBotModeOriginsStamp,
  startedWorkRecord,
} from '../bots/bot-mode-origins';
import { forkOpenWorktreeTabs } from '../lib/worktree-open-tabs-fork';
import {
  readExistingTabDispatch,
  type ChatServiceOptions,
  type ExistingTabDispatchOptions,
} from '../services/chat-service';
import { readMainHostedChatTail } from '../services/main-hosted-host-chat';
import {
  mainSendsIntoServedChats,
  withServedSettings,
} from '../services/served-chat-dispatch';
import type { closeRejectedSplitAgentStartup } from '../services/split-agent-startup';
import {
  assertSplitCanBeSaved,
  splitRouteOf,
  type SplitRoute,
} from './split-agent-daemon-send';

interface SplitChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface HostedSplitSource {
  readonly tab: PersistedChatTab;
  readonly options: ExistingTabDispatchOptions;
  readonly route: SplitRoute;
}

export async function admitHostedSplit(
  source: SplitChat,
  caller: { readonly chatTurn: boolean },
): Promise<void> {
  if (!mainSendsIntoServedChats(source.projectId))
    throw canopyCapabilityUnavailableError(
      'This kind of chat cannot start another agent on the background service yet.',
    );
  if (
    (await readBotModeOriginsStamp({
      ...source,
      chatTurn: caller.chatTurn,
    })) !== undefined
  )
    throw canopyCapabilityUnavailableError(
      'This chat was started by a Bot, and the background service cannot keep that on a new chat yet.',
    );
}

export async function checkedStarter(
  source: SplitChat,
): Promise<StoredBotModeOrigins | undefined> {
  const { botModeOrigins, starterRecorded } = await startedWorkRecord(source);
  return starterRecorded === true || botModeOrigins.length > 0
    ? botModeOrigins
    : undefined;
}

export async function splitStarterForDaemon(
  source: SplitChat,
): Promise<StoredBotModeOrigins> {
  const starter = await checkedStarter(source);
  if (starter === undefined)
    throw canopyCapabilityUnavailableError(
      "The app couldn't confirm who started this chat's turn, so the new chat's first turn wasn't started.",
    );
  return starter;
}

export async function readHostedSplitSource(
  source: SplitChat,
  caller: { readonly chatTurn: boolean },
): Promise<HostedSplitSource> {
  const { tab, options } = await readExistingTabDispatch(
    source.projectId,
    source.worktreeId,
    source.chatId,
  );
  const messages = await readMainHostedChatTail(source);
  const plain = await withServedSettings((): PersistedChatTab => ({
    id: tab.id,
    kind: 'chat',
    title: tab.title,
    customTitle: tab.customTitle,
    description: tab.description,
    createdAt: tab.createdAt,
    messages: [...messages],
    providerType: tab.providerType,
    executionHarness: tab.executionHarness,
    model: tab.model,
    modelConfig: tab.modelConfig,
    thinkingLevel: tab.thinkingLevel,
    planMode: tab.planMode,
    pluginSelections: tab.pluginSelections,
    selectedRepoId: tab.selectedRepoId,
    sdkSessionId: tab.sdkSessionId,
  }));
  const harness = resolvePersistedChatExecutionHarness(plain);
  if (harness !== 'claude' && harness !== 'codex')
    throw canopyCapabilityUnavailableError(
      'This agent cannot run on the background service yet.',
    );
  if (options.deferredToolsAllowed === false)
    throw canopyCapabilityUnavailableError(
      'A chat with tools turned off cannot start another agent on the background service yet.',
    );
  const origins = caller.chatTurn ? await checkedStarter(source) : undefined;
  return {
    tab: plain,
    options,
    route: await splitRouteOf(source, options, origins),
  };
}

export async function hostedSplitCommand(
  request: ChatCommandRequest,
): Promise<ChatCommandResult> {
  const { dispatchCanonicalChatCommand } = await import('../ipc/chat');
  return dispatchCanonicalChatCommand(request);
}

export async function publishHostedSplit(
  source: SplitChat,
  destination: { readonly projectId: string; readonly worktreeId: string },
  cloned: PersistedChatTab,
  sourceInterfaceMode?: ExistingTabDispatchOptions['interfaceMode'],
  sourceRead?: Pick<HostedSplitSource, 'options' | 'route'>,
): Promise<void> {
  const atMessageId = cloned.forkedFrom?.atMessageId;
  const inDaemon = sourceRead?.route === 'daemon';
  if (inDaemon)
    assertSplitCanBeSaved(
      sourceRead.options,
      cloned,
      destination.worktreeId !== source.worktreeId,
    );
  if (destination.worktreeId !== source.worktreeId) {
    const { sdkSessionId, ...withoutSession } = cloned;
    const claude = resolvePersistedChatExecutionHarness(cloned) === 'claude';
    const bindings = await forkOpenWorktreeTabs({
      projectId: destination.projectId,
      sourceWorktreeId: source.worktreeId,
      destinationWorktreeId: destination.worktreeId,
      forkPanelLayout: false,
      selectedTab: {
        sourceTabId: source.chatId,
        destinationTab: claude
          ? { ...withoutSession, sdkSessionId }
          : withoutSession,
        ...(atMessageId ? { throughMessageId: atMessageId } : {}),
      },
    });
    if (!bindings.has(source.chatId))
      throw new Error('The source chat cannot be forked.');
    return;
  }
  const result = await hostedSplitCommand({
    schemaVersion: 1,
    commandId: randomUUID(),
    projectId: source.projectId,
    worktreeId: source.worktreeId,
    command: {
      type: 'chat.fork_tab',
      sourceTabId: source.chatId,
      targetTabId: cloned.id,
      ...(atMessageId ? { atMessageId } : {}),
      ...(inDaemon && resolvePersistedChatExecutionHarness(cloned) === 'claude'
        ? { answersOpenCalls: true as const }
        : {}),
    },
  });
  if (result.outcome !== 'applied')
    throw new Error(
      result.reason ?? 'The source chat cannot be forked canonically.',
    );
  if (!isTerminalBackedInterfaceMode(sourceInterfaceMode)) return;
  const native = await hostedSplitCommand({
    schemaVersion: 1,
    commandId: randomUUID(),
    projectId: source.projectId,
    worktreeId: source.worktreeId,
    command: {
      type: 'chat.patch_tab_settings',
      tabId: cloned.id,
      patch: { interfaceMode: 'canopy' },
    },
  });
  if (native.outcome !== 'applied')
    throw new Error(
      native.reason ?? 'The new chat could not leave the terminal.',
    );
}

export function hostedSplitFirstSend(
  options: ExistingTabDispatchOptions,
  cloned: PersistedChatTab,
): ExistingTabDispatchOptions &
  Pick<ChatSendMessageRequest, 'pendingSystemInstructions'> {
  const settings = { ...options };
  delete settings.sdkSessionId;
  delete settings.globalInstructionsSnapshot;
  delete settings.codexReconstructionSeedId;
  delete settings.claudeForkSession;
  delete settings.claudeForkResumeAt;
  delete settings.claudeForkStartsFresh;
  const codexThread =
    resolvePersistedChatExecutionHarness(cloned) === 'codex'
      ? cloned.sdkSessionId
      : undefined;
  return {
    ...settings,
    interfaceMode: 'canopy',
    ...(codexThread ? { sdkSessionId: codexThread } : {}),
    pendingSystemInstructions: cloned.pendingSystemInstructions,
  };
}

export const SPLIT_TASK_INSTRUCTION_ID = 'independent-agent-start';

export const HOSTED_SPLIT_SEND_OPTIONS = {
  unstoredInstructionIds: [SPLIT_TASK_INSTRUCTION_ID],
} as const satisfies Pick<ChatServiceOptions, 'unstoredInstructionIds'>;

export const hostedSplitCleanup: Parameters<
  typeof closeRejectedSplitAgentStartup
>[2] = {
  ingestProviderEvent: () => Promise.resolve(),
  settleRejectedStartup: () => Promise.resolve(),
  command: hostedSplitCommand,
};
