import { isAbsolute, join } from 'node:path';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import {
  CoreChatTranscriptPageResultSchema,
  CoreChatUndeliveredInputsSchema,
  type CanopyQueryResult,
  type CoreChatTranscriptPageResult,
} from '@canopy/protocol/canopy-core';
import type {
  ArchivedChatSummary,
  ChatStateChangedEvent,
  ChatStateSnapshot,
  ChatTranscriptBlocksPage,
  McpQuestion,
  PersistedChatBlock,
  PersistedChatMessage,
  PersistedChatTab,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import {
  isModelHarness,
  isChatThinkingLevel,
} from '@canopy/desktop-shared/types';
import {
  parseChatAgentSentInfo,
  parseChatWatcherFiredInfo,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import type {
  TranscriptPage,
  TranscriptTurnSummary,
} from '@canopy/agent-transcript/transcript-storage';
import { computeTurnSummary } from '@canopy/desktop-shared/lib/turn-utils';
import {
  isRemoteControlChatAgentProviderType,
  isTurnOutcomeCounts,
} from '@canopy/protocol/remote-control/shell';
import { canopyInternalError } from '@canopy/core-runtime/runtime/errors';
import { savedModelConfig, savedTabFields } from './daemon-chat-saved-tab';
import {
  noteSavedUsageLimitNotice,
  savedUsageLimitNotice,
} from './daemon-usage-limit-notice';
import {
  isPersistedChatBlock,
  isPersistedChatMessage,
} from '../lib/persisted-chat-message-validation';
import {
  answerTabFields,
  noteUnreadTabFields,
  unreadTabFieldNames,
} from './daemon-chat-tab-fields';
import { CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY } from '@canopy/protocol/canopy-core';

type Snapshot = CanopyQueryResult<'core.chat.snapshot.get'>;

export function archivedChatSummaryFromSnapshot(
  archive: Snapshot['archives'][number],
): ArchivedChatSummary {
  return {
    chatId: archive.chatId,
    title: archive.storedTitle ?? archive.title,
    ...(archive.customTitle === undefined
      ? {}
      : { customTitle: archive.customTitle }),
    ...(archive.description === undefined
      ? {}
      : { description: archive.description }),
    ...(isRemoteControlChatAgentProviderType(archive.providerId)
      ? { providerType: archive.providerId }
      : {}),
    ...(archive.modelId === undefined ? {} : { model: archive.modelId }),
    turnCount: archive.turnCount,
    archivedAt: archive.archivedAt,
    createdAt: archive.createdAt,
    restorable: archive.restorable,
    unread: archive.unread,
  };
}

type ChatScope = { readonly projectId: string; readonly worktreeId: string };

function undeliveredLedger(
  scope: ChatScope,
  chatId: string,
  value: unknown,
): PersistedChatTab['inputDelivery'] {
  const rows = CoreChatUndeliveredInputsSchema.safeParse(value);
  if (!rows.success) return undefined;
  return {
    version: 1,
    epoch: 0,
    rows: rows.data.map((row) => {
      const { id, notDelivered, generatedBy, attachmentCount } = row;
      const watcherFired = parseChatWatcherFiredInfo(row.watcherFired);
      const agentSent = parseChatAgentSentInfo(row.agentSent);
      const currentAttemptId = `${id}:shown`;
      return {
        id,
        revision: row.revision,
        createdAt: 0,
        state: row.state,
        text: row.text,
        settingsKey: '',
        draft: row.draft,
        reason: row.reason,
        editResubmits: row.editResubmits,
        editToken: row.editToken,
        currentAttemptId,
        ...(notDelivered && {
          notDelivered: { attemptId: currentAttemptId, at: 0 },
        }),
        attempts: [
          {
            id: currentAttemptId,
            generation: 'core-daemon',
            provider: 'claude' as const,
            createdAt: 0,
          },
        ],
        payload: {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
          userMessageId: id,
          text: row.text,
          ...(watcherFired && { watcherFired }),
          ...(agentSent && { agentSent }),
          ...(generatedBy === 'answer' && { asyncQuestionId: id }),
          ...(generatedBy === 'automation' && {
            initiationSource: 'automation' as const,
            automationName: 'automation',
          }),
          ...(attachmentCount !== undefined && {
            attachmentPaths: Array.from({ length: attachmentCount }, () => ''),
          }),
        },
      };
    }),
  };
}

export function unloadedTab(
  tab: Snapshot['tabs']['items'][number],
): PersistedChatTab {
  const { settings, facts } = tab;
  const provider = settings?.providerId ?? tab.providerId;
  const view: PersistedChatTab = {
    id: tab.chatId,
    kind: tab.kind,
    title: tab.storedTitle ?? tab.title,
    customTitle: settings?.customTitle ?? undefined,
    description: facts?.description,
    createdAt: tab.createdAt,
    readOnly: tab.readOnly,
    staleSessionDetected: facts?.staleSession && {
      droppedMessageText: '',
      ...(facts.staleSession.droppedInputMode && {
        droppedInputMode: facts.staleSession.droppedInputMode,
      }),
    },
    unread: tab.unread,
    messages: [],
    transcriptLoaded: false,
    ...(tab.transcriptRevision === undefined
      ? {}
      : {
          transcript: {
            format: 'complete-message-jsonl-v1',
            committedMessageCount: facts?.messageCount ?? 0,
            committedByteLength: 0,
            transcriptRevision: tab.transcriptRevision,
            hasActiveSidecar: false,
            todos: tab.todos,
            taskTodos: tab.taskTodos,
          },
        }),
    model: settings?.model ?? tab.modelId ?? undefined,
    modelConfig: savedModelConfig(tab),
    modelSelectionMode:
      settings?.modelSelectionMode === 'auto' ? 'auto' : undefined,
    modelExplicitlyChosen: facts?.modelExplicitlyChosen,
    ...(facts?.selectedRepoId === undefined
      ? {}
      : { selectedRepoId: facts.selectedRepoId }),
    ...(facts?.deferredToolsAllowed === undefined
      ? {}
      : { deferredToolsAllowed: facts.deferredToolsAllowed }),
    providerType: isRemoteControlChatAgentProviderType(provider)
      ? provider
      : undefined,
    executionHarness: isModelHarness(settings?.executionHarness)
      ? settings.executionHarness
      : undefined,
    thinkingLevel: isChatThinkingLevel(settings?.thinkingLevel)
      ? settings.thinkingLevel
      : undefined,
    approvalMode: settings?.approvalMode ?? undefined,
    interfaceMode: settings?.interfaceMode ?? undefined,
    planMode: settings?.planMode,
    trackedPlanImplementation: tab.trackedPlanImplementation,
    usage: tab.usage && {
      ...tab.usage,
      durationMs: tab.usage.durationMs ?? 0,
      durationApiMs: tab.usage.durationApiMs ?? 0,
    },
    ...savedUsageLimitNotice(tab.usageLimit),
    aiCreditsNoBillingSource: tab.noBillingSource,
    aiCreditsRefusedInputs: tab.refusedInputs,
    ...savedTabFields(tab),
  };
  const noted = noteUnreadTabFields(view, tab);
  Reflect.set(
    noted,
    CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY,
    unreadTabFieldNames(noted),
  );
  return noted;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => typeof item === 'string')
  );
}

function isDaemonQuestionItem(value: unknown): value is McpQuestion {
  return (
    record(value) &&
    typeof value.question === 'string' &&
    isStringArray(value.options) &&
    (value.id === undefined || typeof value.id === 'string')
  );
}

function daemonPendingQuestions(
  rows: Snapshot['pendingQuestions'],
): PersistedPendingQuestion[] | undefined {
  if (rows === undefined) return undefined;
  return rows.map((row): PersistedPendingQuestion => {
    const { requestId, chatId, toolUseId, delivery, questionOwner } = row;
    const questions = row.questions.flatMap((item): McpQuestion[] =>
      isDaemonQuestionItem(item) ? [item] : [],
    );
    if (
      questions.length !== row.questions.length ||
      (delivery !== undefined && delivery !== 'async') ||
      (questionOwner !== undefined && typeof questionOwner !== 'string')
    )
      unreadable();
    return {
      requestId,
      chatId,
      questions,
      ...(toolUseId === undefined ? {} : { toolUseId }),
      ...(delivery === undefined ? {} : { delivery }),
      ...(questionOwner === undefined ? {} : { questionOwner }),
    };
  });
}

export function daemonChatSnapshot(
  snapshot: Snapshot,
  options: {
    readonly forWindow?: boolean;
  } = {},
): ChatStateSnapshot {
  const { workspaceId: projectId, worktreeId, revision, tabs } = snapshot;
  if ((snapshot.unreadQuestionChatIds ?? []).length > 0) unreadable();
  const pendingQuestions = daemonPendingQuestions(snapshot.pendingQuestions);
  for (const { chatId, usageLimit } of tabs.items)
    if (usageLimit?.dismissed === false)
      noteSavedUsageLimitNotice({ projectId, worktreeId, chatId });
  return {
    schemaVersion: 1,
    projectId,
    worktreeId,
    revision,
    tabsFile: {
      version: 1,
      revision,
      activeTabId: tabs.activeTabId,
      tabs: tabs.items.map((tab) => {
        const view = unloadedTab(tab);
        const inputDelivery = options.forWindow
          ? undeliveredLedger(
              { projectId, worktreeId },
              tab.chatId,
              Reflect.get(tab, 'undeliveredInputs'),
            )
          : undefined;
        return inputDelivery
          ? answerTabFields(view, { inputDelivery }, ['inputDelivery'], [])
          : view;
      }),
      ...(pendingQuestions ? { pendingQuestions } : {}),
    },
    archives: snapshot.archives.map(archivedChatSummaryFromSnapshot),
    runtimeByChatId: Object.fromEntries(
      Object.entries(snapshot.runtimeByChatId).map(
        ([
          id,
          {
            status,
            queuedMessageIds,
            lastActivityAt,
            activeTurnId,
            activeTurnStartedAt,
          },
        ]) => [
          id,
          {
            status,
            queuedMessageIds,
            lastActivityAt,
            ...(options.forWindow &&
              activeTurnId !== undefined &&
              activeTurnStartedAt !== undefined && {
                activeTurn: {
                  userMessageId: activeTurnId,
                  startedAt: activeTurnStartedAt,
                },
              }),
          },
        ],
      ),
    ),
    queue: snapshot.queue.map(({ chatId, entries }) => {
      const messageIds = new Map(
        options.forWindow
          ? snapshot.runtimeByChatId[chatId]?.queuedInputs?.map(
              ({ queueId, inputId }) => [queueId, inputId] as const,
            )
          : undefined,
      );
      return {
        projectId,
        worktreeId,
        chatId,
        queue: entries.map(
          ({ id, origin, enqueuedAtMs, revision: entryRevision, text }) => {
            const messageId = messageIds.get(id);
            return {
              id,
              origin,
              enqueuedAtMs,
              revision: entryRevision,
              text: text ?? '',
              ...(messageId !== undefined && {
                supersedesUserMessageId: messageId,
              }),
            };
          },
        ),
      };
    }),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unreadable(): never {
  throw canopyInternalError('The daemon returned an invalid chat transcript.');
}

export function generatedImagePath(parts: unknown): string {
  if (
    !Array.isArray(parts) ||
    !parts.length ||
    !parts.every(
      (part: unknown) =>
        typeof part === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part),
    )
  )
    return '';
  const home = resolveCodexHomeFromEnvironment();
  return home && isAbsolute(home)
    ? join(home, 'generated_images', parts.join('/'))
    : '';
}

function withSessionRestart(
  message: PersistedChatMessage,
): PersistedChatMessage {
  if (!Object.prototype.hasOwnProperty.call(message, 'sessionRestart'))
    return message;
  const { blocks, ...next } = message;
  const named: unknown = Reflect.get(next, 'sessionRestart');
  Reflect.deleteProperty(next, 'sessionRestart');
  const block: unknown = record(named) && {
    ...named,
    type: 'session_restart_info',
  };
  return {
    ...next,
    blocks: isPersistedChatBlock(block) ? [...blocks, block] : blocks,
  };
}

export function daemonLegacyChatEvent(
  event: ChatStateChangedEvent,
): ChatStateChangedEvent {
  const restore = (message: PersistedChatMessage): PersistedChatMessage =>
    withSessionRestart({
      ...message,
      blocks: message.blocks.map((block) =>
        block.type === 'image' || block.type === 'file_references'
          ? blockFromWire(block)
          : block,
      ),
    });
  const withLedger = <T extends object>(chatId: string, value: T): T => {
    if (!Object.prototype.hasOwnProperty.call(value, 'undeliveredInputs'))
      return value;
    const next = { ...value };
    const listed: unknown = Reflect.get(next, 'undeliveredInputs');
    Reflect.deleteProperty(next, 'undeliveredInputs');
    const inputDelivery = undeliveredLedger(event, chatId, listed);
    return inputDelivery ? { ...next, inputDelivery } : next;
  };
  return {
    ...event,
    changes: event.changes.map((change) => {
      switch (change.type) {
        case 'tab.metadata_patched':
          return { ...change, patch: withLedger(change.tabId, change.patch) };
        case 'tab.upserted':
          return {
            ...change,
            tab: {
              ...withLedger(change.tab.id, change.tab),
              transcriptWindow: eventWindow(change.tab.transcriptWindow),
              messages: change.tab.messages.map(restore),
            },
          };
        case 'message.upserted':
          return { ...change, message: restore(change.message) };
        case 'messages.replaced':
          return { ...change, messages: change.messages.map(restore) };
        default:
          return change;
      }
    }),
  };
}

function eventWindow(value: unknown): PersistedChatTab['transcriptWindow'] {
  if (value === undefined) return undefined;
  if (!record(value)) return unreadable();
  const page = CoreChatTranscriptPageResultSchema.safeParse({
    ...value,
    messages: [],
  });
  if (!page.success) return unreadable();
  const { messages, ...window } = daemonTranscriptPage(page.data);
  void messages;
  return window;
}

function blockFromWire(block: unknown): PersistedChatBlock {
  if (!record(block)) return unreadable();
  let projected = block;
  if (block.type === 'image') {
    const { generatedImageParts, ...image } = block;
    projected = { ...image, path: generatedImagePath(generatedImageParts) };
  }
  if (block.type === 'file_references' && Array.isArray(block.references)) {
    projected = {
      ...block,
      references: block.references.map((reference: unknown) =>
        record(reference)
          ? {
              ...reference,
              displayPath:
                typeof reference.displayPath === 'string'
                  ? reference.displayPath
                  : '',
              absolutePath: '',
            }
          : unreadable(),
      ),
    };
  }
  if (!isPersistedChatBlock(projected)) return unreadable();
  return projected;
}

function messageFromWire(value: unknown): PersistedChatMessage {
  if (!record(value) || !Array.isArray(value.blocks)) return unreadable();
  const message = { ...value, blocks: value.blocks.map(blockFromWire) };
  if (!isPersistedChatMessage(message)) return unreadable();
  return message;
}

function ordinal(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function strings(value: unknown): boolean {
  return (
    Array.isArray(value) && value.every((id: unknown) => typeof id === 'string')
  );
}

function turnFields(value: unknown): boolean {
  if (!record(value)) return false;
  const { summary } = value;
  return (
    typeof value.complete === 'boolean' &&
    strings(value.finalMessageIds) &&
    record(summary) &&
    Object.keys(computeTurnSummary([])).every((key) => ordinal(summary[key])) &&
    (value.outcomes === undefined || isTurnOutcomeCounts(value.outcomes)) &&
    (value.recoveredFailed === undefined || ordinal(value.recoveredFailed))
  );
}

function isTurn(value: unknown): value is TranscriptTurnSummary {
  return (
    record(value) &&
    typeof value.id === 'string' &&
    ordinal(value.start) &&
    ordinal(value.end) &&
    value.end > value.start &&
    turnFields(value) &&
    (value.frameTimer === undefined ||
      isPersistedChatMessage(value.frameTimer)) &&
    (value.before === undefined || ordinal(value.before)) &&
    (value.deniedToolUseIds === undefined || strings(value.deniedToolUseIds)) &&
    (value.continuations === undefined ||
      (record(value.continuations) &&
        Object.values(value.continuations).every(turnFields)))
  );
}

export function daemonTranscriptPage(
  page: CoreChatTranscriptPageResult,
): TranscriptPage {
  const { messages, latestHumanMessage, turns, ...window } = page;
  if (turns && !turns.every(isTurn)) return unreadable();
  return {
    ...window,
    messages: messages.map(messageFromWire),
    ...(latestHumanMessage
      ? { latestHumanMessage: messageFromWire(latestHumanMessage) }
      : {}),
    ...(turns ? { turns } : {}),
  };
}

export function daemonTranscriptBlocks(
  page: CanopyQueryResult<'core.chat.transcript.blocks.page'>,
): ChatTranscriptBlocksPage {
  if (!('blocks' in page)) return unreadable();
  return { ...page, blocks: page.blocks.map(blockFromWire) };
}
