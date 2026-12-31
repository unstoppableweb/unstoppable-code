import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_ARCHIVED_TAB_FIELDS,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY,
  CORE_CHAT_HOST_ONLY_TAB_FIELDS,
} from '@canopy/protocol/canopy-core';

type SnapshotTab =
  CanopyQueryResult<'core.chat.snapshot.get'>['tabs']['items'][number];
type TabField = keyof PersistedChatTab;

const TAB_FIELD_SOURCE = {
  id: 'carried',
  kind: 'carried',
  title: 'carried',
  createdAt: 'carried',
  readOnly: 'carried',
  unread: 'carried',
  messages: 'carried',
  transcriptLoaded: 'carried',
  transcript: 'carried',
  model: 'carried',
  providerType: 'carried',
  trackedPlanImplementation: 'carried',
  usage: 'carried',
  aiCreditsNoBillingSource: 'carried',
  aiCreditsRefusedInputs: 'carried',
  customTitle: 'settings',
  modelSelectionMode: 'settings',
  executionHarness: 'settings',
  thinkingLevel: 'settings',
  approvalMode: 'settings',
  interfaceMode: 'settings',
  planMode: 'settings',
  description: 'facts',
  modelExplicitlyChosen: 'facts',
  pluginSelections: 'facts',
  staleSessionDetected: 'facts',
  forkedFrom: 'history',
  providerSwitchSeedPending: 'history',
  modelConfig: 'unread',
  claudeConnectorAvailability: 'unread',
  attentionDismissedAt: 'unread',
  selectedRepoId: 'turn_settings',
  claudeTerminal: 'unread',
  hookTerminalPrompt: 'unread',
  mcpActivation: 'unread',
  executionContext: 'unread',
  lastAcceptedUserMessageId: 'unread',
  unacceptedTurnEnds: 'unread',
  turnEnds: 'unread',
  rootTurnInputIds: 'unread',
  remoteTurnLatch: 'unread',
  remoteTurnPendingBind: 'unread',
  reducedRootTerminalTurnIds: 'unread',
  interruptedTurns: 'unread',
  inputDelivery: 'unread',
  terminalPlanDeliveries: 'unread',
  autoRoutedModels: 'unread',
  automaticTitleState: 'unread',
  capturedHarness: 'unread',
  transcriptWindow: 'unread',
  memoryByMessageId: 'unread',
  agentArtifactCarryByTurn: 'unread',
  filePath: 'empty_file',
  fileViewMode: 'file',
  fileDiffContext: 'unread',
  pinned: 'unread',
  role: 'unread',
  sessionApprovalRules: 'unread',
  codexFastModeEnabled: 'unread',
  retainedCodexSpeed: 'unread',
  billingExplicitlyChosen: 'unread',
  thinkingLevelExplicit: 'unread',
  defaultStampModel: 'unread',
  executionHarnessExplicitlyChosen: 'unread',
  unreadMarkedManually: 'unread',
  markerRevision: 'unread',
  pendingPlanExit: 'unread',
  pendingPlanExitRequestId: 'unread',
  planReviewAdmissionId: 'unread',
  trackedPlanId: 'unread',
  trackedPlanSource: 'unread',
  trackedPlanReviewStatus: 'unread',
  pendingSystemInstructions: 'unread',
  hasOutstandingProposal: 'unread',
  latestRevisionNumber: 'unread',
  proposalMode: 'unread',
  sdkSessionId: 'unread',
  guessedSdkSessionId: 'unread',
  globalInstructionsSnapshot: 'unread',
  codexReconstructionSeedId: 'unread',
  providerSessions: 'unread',
  claudeForkSessionOnNextSend: 'unread',
  autoArchive: 'unread',
  autoArchiveTurnId: 'unread',
  newChatStartedWatcherPending: 'unread',
  newChatStartedWatcherFiredAt: 'unread',
  adhocMigrationSource: 'unread',
  sharedRun: 'unread',
  pendingRevertAttachmentPath: 'unread',
  pendingClaudeTerminalWatcherMessages: 'unread',
  scheduledSendDraft: 'unread',
  importedFrom: 'unread',
  llmProviderUsageLimitBanner: 'unread',
  dismissedLlmProviderUsageLimitBannerKey: 'unread',
  claudeUsageLimitBanner: 'unread',
  dismissedClaudeUsageLimitBannerKey: 'unread',
  aiCreditsRouting: 'unread',
  aiCreditsRouted: 'unread',
  subscriptionBillingOverride: 'unread',
  portablePluginSelections: 'unread',
  disabledGlobalPluginSelections: 'unread',
  inheritedPluginDefaultsVersion: 'unread',
  deferredToolsAllowed: 'turn_settings',
  discovery: 'unread',
  agentUsage: 'unread',
  turnDiffs: 'unread',
  turnFeedback: 'unread',
} as const satisfies Record<
  TabField,
  | 'carried'
  | 'settings'
  | 'facts'
  | 'history'
  | 'turn_settings'
  | 'file'
  | 'empty_file'
  | 'unread'
>;

const unreadByTab = new WeakMap<PersistedChatTab, ReadonlySet<string>>();
const countedEmpty = new WeakSet<PersistedChatTab>();
const pickedNone = new WeakSet<PersistedChatTab>();
const unreadableByTab = new WeakMap<PersistedChatTab, readonly TabField[]>();

export function isChatTabFieldUnreadable(
  tab: PersistedChatTab,
  field: TabField,
): boolean {
  return unreadableByTab.get(tab)?.includes(field) === true;
}

function unreadOnRow(field: string, source: string, row: SnapshotTab): boolean {
  const { facts, settings } = row;
  if (source === 'carried') return false;
  if (source === 'settings') return settings === undefined;
  if (source === 'history') return (facts?.messageCount ?? Infinity) > 1;
  if (source === 'turn_settings')
    return facts?.hasProviderSession === undefined;
  if (source === 'empty_file') return row.saved?.file?.empty !== true;
  if (source === 'file') return row.saved?.file?.viewMode === undefined;
  if (source === 'unread' || facts === undefined) return true;
  if (field === 'pluginSelections')
    return facts.hasPluginSelections !== undefined;
  if (field === 'staleSessionDetected') return facts.staleSession !== undefined;
  return false;
}

export const CHAT_TAB_FIELD_NAMES: readonly string[] =
  Object.keys(TAB_FIELD_SOURCE);

export function unreadTabFieldNames(tab: PersistedChatTab): string[] {
  return [...(unreadByTab.get(tab) ?? [])]
    .filter((field) => !CORE_CHAT_HOST_ONLY_TAB_FIELDS.has(field))
    .sort();
}

export function noteUnreadTabFields(
  tab: PersistedChatTab,
  row: SnapshotTab,
): PersistedChatTab {
  if (row.facts?.messageCount === 0) countedEmpty.add(tab);
  if (row.facts?.hasPluginSelections === false) pickedNone.add(tab);
  unreadByTab.set(
    tab,
    new Set(
      Object.entries(TAB_FIELD_SOURCE).flatMap(([field, source]) =>
        unreadOnRow(field, source, row) ? [field] : [],
      ),
    ),
  );
  return tab;
}

export function noteArchivedTabFields(tab: PersistedChatTab): PersistedChatTab {
  unreadByTab.set(
    tab,
    new Set(
      Object.keys(TAB_FIELD_SOURCE).filter(
        (field) => !CORE_CHAT_ARCHIVED_TAB_FIELDS.includes(field),
      ),
    ),
  );
  return tab;
}

export function isChatCountedEmpty(tab: PersistedChatTab): boolean {
  return countedEmpty.has(tab);
}

const UNREAD_REASON = 'chat_field_unread';

export function chatTabFieldUnread(
  field: string,
  message = 'This chat has settings that cannot be read here yet.',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: UNREAD_REASON, field },
    retry: { kind: 'never' },
  });
}

export function isChatTabFieldUnread(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { details } = error.payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === UNREAD_REASON
  );
}

export function isDaemonSnapshotTab(tab: PersistedChatTab): boolean {
  return unreadByTab.has(tab);
}

const owesNothing = new AsyncLocalStorage<string>();

const knownToOweNothing = (tab: PersistedChatTab, field: string): boolean =>
  field === 'providerSwitchSeedPending' && owesNothing.getStore() === tab.id;

export function hasNoPluginPicks(tab: PersistedChatTab): boolean {
  return pickedNone.has(tab);
}

export function isChatTabFieldRead(
  tab: PersistedChatTab,
  field: TabField,
): boolean {
  return (
    knownToOweNothing(tab, field) || unreadByTab.get(tab)?.has(field) !== true
  );
}

export function answeredToolsPermission(tab: PersistedChatTab): {
  readonly deferredToolsAllowed?: boolean;
} {
  return isChatTabFieldRead(tab, 'deferredToolsAllowed')
    ? { deferredToolsAllowed: tab.deferredToolsAllowed !== false }
    : {};
}

export function unreadPluginSelections(tab: PersistedChatTab): {
  readonly pluginSelectionsUnread?: true;
} {
  return isChatTabFieldRead(tab, 'pluginSelections') || hasNoPluginPicks(tab)
    ? {}
    : { pluginSelectionsUnread: true };
}

export function mayOweEarlierMessages(
  tab: PersistedChatTab,
  ownPromptStored = false,
): boolean {
  if (knownToOweNothing(tab, 'providerSwitchSeedPending')) return false;
  if (!isChatTabFieldRead(tab, 'providerSwitchSeedPending')) return true;
  if (tab.providerSwitchSeedPending !== undefined)
    return tab.providerSwitchSeedPending;
  const source: string = TAB_FIELD_SOURCE.providerSwitchSeedPending;
  return (
    source === 'history' &&
    (tab.transcript?.committedMessageCount ?? 0) > (ownPromptStored ? 1 : 0)
  );
}

export function refuseUnreadTabFields(tab: PersistedChatTab): PersistedChatTab {
  const noted =
    unreadByTab.get(tab) ??
    new Set(
      Object.entries(TAB_FIELD_SOURCE).flatMap(([field, source]) =>
        source !== 'carried' && Reflect.get(tab, field) === undefined
          ? [field]
          : [],
      ),
    );
  const unread = new Set(
    [...noted].filter((field) => !knownToOweNothing(tab, field)),
  );
  const guarded = { ...tab };
  for (const field of unread)
    Object.defineProperty(guarded, field, {
      enumerable: true,
      configurable: true,
      get: (): never => {
        throw chatTabFieldUnread(field);
      },
    });
  unreadByTab.set(guarded, unread);
  const unreadable = unreadableByTab.get(tab);
  if (unreadable) unreadableByTab.set(guarded, unreadable);
  return guarded;
}

export function answerTabFields(
  tab: PersistedChatTab,
  stored: Partial<PersistedChatTab>,
  answered: readonly TabField[],
  unreadable: readonly TabField[],
): PersistedChatTab {
  const noted = unreadByTab.get(tab);
  if (!noted) return tab;
  const unread = new Set(noted);
  const next = { ...tab };
  for (const field of answered) {
    Reflect.set(next, field, stored[field]);
    unread.delete(field);
  }
  for (const field of unreadable) unread.add(field);
  unreadByTab.set(next, unread);
  if (unreadable.length) unreadableByTab.set(next, unreadable);
  Reflect.set(
    next,
    CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY,
    unreadTabFieldNames(next),
  );
  return next;
}
