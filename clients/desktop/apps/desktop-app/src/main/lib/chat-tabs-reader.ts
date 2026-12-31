import './chat-storage-host-ports';
import { AsyncLocalStorage } from 'node:async_hooks';
import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  answerTabFields,
  chatTabFieldUnread,
  isChatTabFieldRead,
  refuseUnreadTabFields,
} from '../canopy-runtime/daemon-chat-tab-fields';
import type {
  ChatReadSelection,
  TranscriptConsumeOptions,
} from '../services/chat-state-v2-backend';
import {
  type AgentModelConfig,
  type AgentProviderType,
  type ApprovalMode,
  type ChatModel,
  type ChatTabsFile,
  type PersistedChatMessage,
  type PersistedChatTab,
  type PluginSelectionTombstones,
  type SharedRunMetadata,
  type ModelHarness,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { chatInheritsProjectDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { hasPersistentEffort } from '../remote-control/host/persistent-effort-compatibility';
import { SERVICE_AWAY_KINDS } from './rebase-resolution-launch-error';
import { isRecord } from './type-guards';
import { validateWorktreeChatScope } from './validation';
import { isPersistedChatTab } from '@canopy/core-runtime/node/chat/storage/persisted-chat-tab-validation';
import {
  chatLastMessageRole,
  type ChatLastMessageRole,
} from './chat-last-message-role';

const pendingRoleReads = new Map<
  string,
  Promise<ChatLastMessageRole | undefined>
>();
const LEGACY_ROLE_MAX_MESSAGES = 500;

export async function readChatLastMessageRole(
  projectId: string,
  worktreeId: string,
  tab: PersistedChatTab,
): Promise<ChatLastMessageRole | undefined> {
  const role = chatLastMessageRole(tab);
  if (role || !tab.transcript) return role;
  const count = tab.transcript.messageCount;
  if (count === 0 || count === undefined || count > LEGACY_ROLE_MAX_MESSAGES)
    return undefined;
  const { resolveChatTabsFilePath } = await import('./resolve-worktree');
  const key = JSON.stringify([
    resolveChatTabsFilePath(projectId, worktreeId),
    tab.id,
    tab.transcript,
  ]);
  const pending = pendingRoleReads.get(key);
  if (pending) return pending;
  const read = (async (): Promise<ChatLastMessageRole | undefined> => {
    const { getChatStateService } =
      await import('../services/chat-state-service');
    return getChatStateService().consumeTranscriptPreview(
      { projectId, worktreeId },
      tab.id,
      async (messages, descriptor) => {
        if (descriptor.lastMessageRole) return descriptor.lastMessageRole;
        if (
          descriptor.messageCount === undefined ||
          descriptor.messageCount > LEGACY_ROLE_MAX_MESSAGES
        )
          return undefined;
        let recovered: ChatLastMessageRole | undefined;
        let scanned = 0;
        for await (const message of messages) {
          if (++scanned > LEGACY_ROLE_MAX_MESSAGES) return undefined;
          if (message.role === 'user' || message.role === 'assistant')
            recovered = message.role;
        }
        return recovered;
      },
    );
  })().catch(() => undefined);
  pendingRoleReads.set(key, read);
  try {
    return await read;
  } finally {
    if (pendingRoleReads.get(key) === read) pendingRoleReads.delete(key);
  }
}

export { isPersistedChatMessage } from './persisted-chat-message-validation';

export type { ChatTabsFile } from '@canopy/desktop-shared/types';

interface HostedReadScope {
  projectId: string;
  worktreeId: string;
  chatId?: string | null;
  onDisconnected?: () => never;
  onServiceAway?: () => void;
  onServiceBusy?: () => void;
}
const hostedReads = new AsyncLocalStorage<HostedReadScope>();

export function withMainHostedChatReads<T>(
  { projectId, worktreeId, chatId, onServiceBusy }: HostedReadScope,
  run: () => Promise<T>,
  onDisconnected?: () => never,
  onServiceAway?: () => void,
): Promise<T> {
  return hostedReads.run(
    {
      projectId,
      worktreeId,
      chatId,
      onDisconnected,
      onServiceAway,
      onServiceBusy,
    },
    run,
  );
}

async function withStoredTurnFields(
  scope: { projectId: string; worktreeId: string },
  tab: PersistedChatTab,
): Promise<PersistedChatTab> {
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(
    { ...scope, chatId: tab.id },
    { includeBillingChoice: true },
  );
  if (read.status === 'unread' && read.disconnected)
    hostedReads.getStore()?.onDisconnected?.();
  if (read.status === 'unread' && SERVICE_AWAY_KINDS.has(read.kind))
    hostedReads.getStore()?.onServiceAway?.();
  if (read.status === 'unread' && read.busy)
    hostedReads.getStore()?.onServiceBusy?.();
  return read.status === 'read' && read.stored.providerType === tab.providerType
    ? answerTabFields(tab, read.stored, read.answered, read.unreadable)
    : tab;
}

function isMainHostedRead(projectId: string, worktreeId: string): boolean {
  const scope = hostedReads.getStore();
  return (
    scope?.projectId === projectId &&
    scope.worktreeId === worktreeId &&
    !isChatStateConstructionAdmitted()
  );
}

function isHostedTurnChat(
  projectId: string,
  worktreeId: string,
  chatId: string | undefined,
): boolean {
  return (
    chatId !== undefined &&
    hostedReads.getStore()?.chatId === chatId &&
    isMainHostedRead(projectId, worktreeId)
  );
}

async function readHostedTranscript(
  projectId: string,
  worktreeId: string,
  chatId: string,
  fullOutputs: boolean,
): Promise<PersistedChatMessage[]> {
  const { readHostedTurnMessages } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  return readHostedTurnMessages(
    { projectId, worktreeId, chatId },
    fullOutputs ? 'full' : 'copied',
  );
}

export async function readChatTabsFile(
  projectId: string,
  worktreeId: string,
  selection: ChatReadSelection = {},
): Promise<ChatTabsFile> {
  validateWorktreeChatScope(projectId, worktreeId);
  if (isMainHostedRead(projectId, worktreeId)) {
    const [onlyChatId, ...otherChatIds] = selection.chatIds ?? [];
    const ownTranscript =
      selection.fullTranscript === true &&
      otherChatIds.length === 0 &&
      isHostedTurnChat(projectId, worktreeId, onlyChatId);
    if (
      (selection.fullTranscript && !ownTranscript) ||
      selection.rawStreamCards ||
      selection.pageOnly ||
      selection.messageAnchor
    )
      throw canopyCapabilityUnavailableError();
    const { readSessionChatScope } =
      await import('../services/session-chat-scope-reads');
    const { tabsFile } = await readSessionChatScope(
      projectId,
      worktreeId,
      selection,
    );
    if (
      selection.chatIds?.some(
        (chatId) => !tabsFile.tabs.some((tab) => tab.id === chatId),
      )
    )
      throw canopyCapabilityUnavailableError();
    const turnChatId =
      selection.chatIds?.length === 1
        ? selection.chatIds[0]
        : hostedReads.getStore()?.chatId;
    const tabs = await Promise.all(
      tabsFile.tabs.map(async (tab) =>
        tab.id === turnChatId
          ? withStoredTurnFields({ projectId, worktreeId }, tab)
          : Promise.resolve(tab),
      ),
    );
    const guarded = tabs.map(refuseUnreadTabFields);
    if (ownTranscript)
      for (const tab of guarded)
        if (tab.id === onlyChatId) {
          tab.messages = await readHostedTranscript(
            projectId,
            worktreeId,
            tab.id,
            false,
          );
          tab.transcriptLoaded = true;
        }
    return { ...tabsFile, tabs: guarded };
  }
  const { getChatStateService } =
    await import('../services/chat-state-service');
  return getChatStateService().getCompatibilityTabs(
    {
      projectId,
      worktreeId,
    },
    selection,
  );
}

export async function readChatTabsFileAt(
  projectId: string,
  worktreeId: string,
  revision: number,
): Promise<ChatTabsFile> {
  validateWorktreeChatScope(projectId, worktreeId);
  const { getChatStateService } =
    await import('../services/chat-state-service');
  return getChatStateService().getCompatibilityTabsAt(
    { projectId, worktreeId },
    revision,
  );
}

export async function readLegacyIncompatibleEffort(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<boolean> {
  validateWorktreeChatScope(projectId, worktreeId);
  if (!isChatStateConstructionAdmitted()) {
    const { readSessionChatSettings } =
      await import('../services/session-chat-scope-reads');
    const tab = await readSessionChatSettings(projectId, worktreeId, chatId);
    if (!tab || !isChatTabFieldRead(tab, 'thinkingLevel'))
      throw chatTabFieldUnread('thinkingLevel');
    return hasPersistentEffort(tab);
  }
  const { getChatStateService } =
    await import('../services/chat-state-service');
  return getChatStateService().hasLegacyIncompatibleEffort(
    { projectId, worktreeId },
    chatId,
  );
}

export async function readChatTranscript(
  projectId: string,
  worktreeId: string,
  chatId: string,
  fullOutputs = false,
  options?: TranscriptConsumeOptions,
): Promise<PersistedChatMessage[]> {
  const { getChatStateService } =
    await import('../services/chat-state-service');
  return getChatStateService().consumeTranscript(
    { projectId, worktreeId },
    chatId,
    fullOutputs,
    async (rows) => {
      const messages: PersistedChatMessage[] = [];
      for await (const message of rows) messages.push(message);
      return messages;
    },
    options,
  );
}

export async function readTurnChatTranscript(
  projectId: string,
  worktreeId: string,
  chatId: string,
  fullOutputs = false,
  options?: TranscriptConsumeOptions,
): Promise<PersistedChatMessage[]> {
  return isHostedTurnChat(projectId, worktreeId, chatId)
    ? readHostedTranscript(projectId, worktreeId, chatId, fullOutputs)
    : readChatTranscript(projectId, worktreeId, chatId, fullOutputs, options);
}

export async function readChatTabsFileForIndex(
  projectId: string,
  worktreeId: string,
): Promise<ChatTabsFile> {
  return readChatTabsFile(projectId, worktreeId);
}

export interface PersistedChatDispatchMetadata {
  hasConversation?: boolean;
  executionHarnessExplicitlyChosen?: boolean;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  model?: ChatModel;
  thinkingLevel?: ThinkingLevel;
  modelConfig?: AgentModelConfig;
  deferredToolsAllowed?: boolean;
  approvalMode?: ApprovalMode;
  providerSwitchSeedPending?: true;
  unreadFields?: readonly (
    | 'deferredToolsAllowed'
    | 'providerSwitchSeedPending'
  )[];
  notStored?: true;
}

export interface PersistedChatPluginInheritance {
  tombstones?: PluginSelectionTombstones;
  inheritsProjectDefaults: boolean;
}

export async function readPersistedChatPluginInheritance(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<PersistedChatPluginInheritance> {
  const hosted = isMainHostedRead(projectId, worktreeId);
  const tabsFile = await readChatTabsFile(projectId, worktreeId).catch(
    (error: unknown): never => {
      if (hosted) throw chatTabFieldUnread('disabledGlobalPluginSelections');
      throw error;
    },
  );
  const tab = tabsFile.tabs.find((candidate) => candidate.id === chatId);
  if (hosted && !tab)
    throw chatTabFieldUnread('disabledGlobalPluginSelections');
  return {
    ...(tab?.disabledGlobalPluginSelections
      ? { tombstones: tab.disabledGlobalPluginSelections }
      : {}),
    inheritsProjectDefaults: chatInheritsProjectDefaults(tab),
  };
}

export async function readPersistedChatDispatchMetadata(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<PersistedChatDispatchMetadata> {
  if (isMainHostedRead(projectId, worktreeId))
    return readMainHostedDispatchMetadata(projectId, worktreeId, chatId);
  const tabsFile = await readChatTabsFile(projectId, worktreeId);
  const tab = tabsFile.tabs.find((candidate) => candidate.id === chatId);
  if (!tab) {
    return {};
  }

  return {
    hasConversation: (tab.transcript?.messageCount ?? tab.messages.length) > 0,
    ...(tab.executionHarnessExplicitlyChosen === true
      ? { executionHarnessExplicitlyChosen: true }
      : {}),
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(tab.executionHarness ? { executionHarness: tab.executionHarness } : {}),
    ...(tab.model ? { model: tab.model } : {}),
    ...(tab.thinkingLevel ? { thinkingLevel: tab.thinkingLevel } : {}),
    ...(tab.modelConfig ? { modelConfig: tab.modelConfig } : {}),
    ...(typeof tab.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: tab.deferredToolsAllowed }
      : {}),
    ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
    ...(tab.providerSwitchSeedPending === true
      ? { providerSwitchSeedPending: true }
      : {}),
  };
}

const MAIN_HOSTED_DISPATCH_UNREAD = [
  'deferredToolsAllowed',
  'providerSwitchSeedPending',
] as const;

async function readMainHostedDispatchMetadata(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<PersistedChatDispatchMetadata> {
  const tabs = await readChatTabsFile(projectId, worktreeId).then(
    (file) => file.tabs,
    () => undefined,
  );
  if (!tabs) return { unreadFields: MAIN_HOSTED_DISPATCH_UNREAD };
  const tab = tabs.find((candidate) => candidate.id === chatId);
  if (!tab)
    return { notStored: true, unreadFields: ['providerSwitchSeedPending'] };
  const read = <K extends keyof PersistedChatTab>(
    field: K,
  ): PersistedChatTab[K] | undefined =>
    isChatTabFieldRead(tab, field) ? tab[field] : undefined;
  const executionHarness = read('executionHarness');
  const thinkingLevel = read('thinkingLevel');
  const approvalMode = read('approvalMode');
  const deferredToolsAllowed = read('deferredToolsAllowed');
  const storesSession = read('sdkSessionId') !== undefined;
  return {
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(tab.model ? { model: tab.model } : {}),
    ...(executionHarness ? { executionHarness } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(approvalMode ? { approvalMode } : {}),
    ...(typeof deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed }
      : {}),
    ...(read('providerSwitchSeedPending') === true
      ? { providerSwitchSeedPending: true }
      : {}),
    unreadFields: MAIN_HOSTED_DISPATCH_UNREAD.filter(
      (field) =>
        !isChatTabFieldRead(tab, field) ||
        (field === 'providerSwitchSeedPending' && storesSession),
    ),
  };
}

export async function readSharedRunMetadata(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<SharedRunMetadata | null> {
  const { readSessionChatSettings } =
    await import('../services/session-chat-scope-reads');
  const tab = await readSessionChatSettings(projectId, worktreeId, chatId);
  return tab?.sharedRun ?? null;
}

export { isPersistedChatTab };

export function isChatTabsFile(value: unknown): value is ChatTabsFile {
  if (!isRecord(value)) {
    return false;
  }

  return (
    value.version === 1 &&
    Array.isArray(value.tabs) &&
    value.tabs.every(isPersistedChatTab) &&
    typeof value.activeTabId === 'string'
  );
}
