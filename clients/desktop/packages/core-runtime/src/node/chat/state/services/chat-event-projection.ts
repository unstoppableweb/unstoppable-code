import type { TranscriptTurnSummary } from '@canopy/agent-transcript/transcript-storage';
import { readMcpActivationRecord } from '@canopy/protocol/mcp-servers';
import { isInternalChatRequest } from '@canopy/agent-transcript/chat-state/internal-chat-row';
import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import { inputRowsHoldEgress } from '@canopy/agent-transcript/chat-state/input-egress';
import type {
  ArchivedChatEntry,
  ArchivedChatSummary,
  ChatCoreMutation,
  ChatRuntimeState,
  ChatStateChange,
  ChatStateChangedEvent,
  ChatTabMetadataPatch,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import type {
  PersistedChatBlock,
  PersistedChatMessage,
} from '@canopy/agent-transcript/types';
import type {
  CoreChatRuntimeEvidence,
  CoreChatTabFacts,
  CoreChatWatcherInputs,
} from '@canopy/protocol/canopy-core';
import { projectUndeliveredInputs } from './chat-input-delivery-state';
import { isVisibleOutputRow } from './chat-markers';
import type { ChatStateCommit } from './chat-state-contracts';
import type { CanonicalChatState } from './chat-state-reducer';

export type ArchivedChatSummarizer = (
  entry: ArchivedChatEntry,
  now: number,
) => ArchivedChatSummary;

type ChatStateProjectionOptions =
  | number
  | {
      now?: number;
      toArchivedSummary?: ArchivedChatSummarizer;
      snapshot?: Pick<CanonicalChatState, 'runtimeByChatId'> &
        Partial<Pick<CanonicalChatState, 'tabsFile'>>;
      markerRaisedChatIds?: readonly string[];
    };

export function projectChatRuntime(
  runtime: ChatRuntimeState,
): ChatRuntimeState {
  const internalQueuedMessageIds = new Set(
    (runtime.queuedMessages ?? [])
      .filter((message) => isInternalChatRequest(message.request))
      .map((message) => message.id),
  );

  return {
    ...runtime,
    queuedMessageIds: runtime.queuedMessageIds.filter(
      (id) => !internalQueuedMessageIds.has(id),
    ),
    ...(runtime.queuedMessages === undefined
      ? {}
      : {
          queuedMessages: runtime.queuedMessages.filter(
            (message) => !isInternalChatRequest(message.request),
          ),
        }),
  };
}

export function chatTabMessageCount(tab: PersistedChatTab): number {
  return (
    tab.transcript?.messageCount ??
    tab.transcript?.committedMessageCount ??
    tab.messages.length
  );
}

export function chatTabUserMessageCount(
  tab: PersistedChatTab,
): number | undefined {
  if (!tab.transcript)
    return tab.messages.filter((message) => message.role === 'user').length;
  const { messageCount, userMessageCount } = tab.transcript;
  return userMessageCount ?? (messageCount === 0 ? 0 : undefined);
}

export function projectChatTabFacts(tab: PersistedChatTab): CoreChatTabFacts {
  const selections = tab.pluginSelections;
  const stale = tab.staleSessionDetected;
  const userMessageCount = chatTabUserMessageCount(tab);
  return {
    messageCount: chatTabMessageCount(tab),
    ...(userMessageCount === undefined ? {} : { userMessageCount }),
    turnOutcomes: chatTurnOutcomes(tab),
    watcherInputs: chatWatcherInputs(tab),
    ...(tab.inputDelivery === undefined || isInputLedger(tab.inputDelivery)
      ? { inputsHoldEgress: inputRowsHoldEgress(tab) }
      : {}),
    ...(tab.defaultStampModel === undefined
      ? {}
      : { defaultStampModel: tab.defaultStampModel }),
    ...(tab.modelExplicitlyChosen === undefined
      ? {}
      : { modelExplicitlyChosen: tab.modelExplicitlyChosen }),
    ...(tab.billingExplicitlyChosen === undefined
      ? {}
      : { billingExplicitlyChosen: tab.billingExplicitlyChosen }),
    ...(tab.description ? { description: tab.description } : {}),
    ...(selections
      ? {
          hasPluginSelections:
            selections.collectionIds.length > 0 ||
            selections.skillRefs.length > 0 ||
            selections.pluginRefs.length > 0 ||
            (selections.mcpServerRefs?.length ?? 0) > 0,
        }
      : {}),
    ...(stale
      ? {
          staleSession: {
            droppedMessageLength:
              typeof stale.droppedMessageText === 'string'
                ? stale.droppedMessageText.length
                : 0,
            droppedFileReferenceCount: stale.droppedFileReferences?.length ?? 0,
            ...(stale.droppedInputMode
              ? { droppedInputMode: stale.droppedInputMode }
              : {}),
          },
        }
      : {}),
  };
}

export function projectChatRuntimeEvidence(
  runtime: ChatRuntimeState,
): CoreChatRuntimeEvidence {
  return {
    hasError: runtime.error !== undefined,
    interrupted: runtime.error?.code === 'interrupted',
    hasActiveTurn: runtime.activeTurn !== undefined,
    canSteer: runtime.steeringCapabilities?.steer === true,
  };
}

export function projectChatStateChanges(
  mutations: readonly ChatCoreMutation[],
  options: ChatStateProjectionOptions = {},
): ChatStateChange[] {
  const now =
    typeof options === 'number' ? options : (options.now ?? Date.now());
  const runtimeByChatId =
    typeof options === 'number' ? undefined : options.snapshot?.runtimeByChatId;

  const summarizeArchive: ArchivedChatSummarizer = (entry, at) => {
    const summarize =
      typeof options === 'number' ? undefined : options.toArchivedSummary;
    if (!summarize)
      throw new Error('Projecting an archived chat needs its host summary.');
    return summarize(entry, at);
  };
  const raisedIds =
    typeof options === 'number' ? undefined : options.markerRaisedChatIds;
  const markerRaised = raisedIds === undefined ? undefined : new Set(raisedIds);

  const snapshotTab = (chatId: string): PersistedChatTab | undefined =>
    typeof options === 'number'
      ? undefined
      : options.snapshot?.tabsFile?.tabs.find(
          (candidate) => candidate.id === chatId,
        );
  const withMarkerRevision = (change: ChatStateChange): ChatStateChange[] => {
    const chatId =
      change.type === 'tab.upserted'
        ? change.tab.id
        : change.type === 'tab.metadata_patched'
          ? change.tabId
          : change.type === 'pending_question.upserted'
            ? change.question.chatId
            : change.type === 'message.upserted' &&
                change.message.role === 'assistant' &&
                change.message.hidden !== true
              ? change.chatId
              : change.type === 'messages.replaced' &&
                  change.messages.some(isVisibleOutputRow)
                ? change.chatId
                : change.type === 'runtime.patched' &&
                    (change.runtime.turn?.endedTurnIds.length ?? 0) > 0
                  ? change.chatId
                  : undefined;
    const markerRevision =
      chatId === undefined ? undefined : snapshotTab(chatId)?.markerRevision;
    if (markerRevision === undefined) return [change];
    if (change.type === 'tab.upserted')
      return change.tab.markerRevision === markerRevision
        ? [change]
        : [{ ...change, tab: { ...change.tab, markerRevision } }];
    if (change.type === 'tab.metadata_patched')
      return change.patch.markerRevision === markerRevision
        ? [change]
        : [{ ...change, patch: { ...change.patch, markerRevision } }];
    return chatId === undefined || markerRaised !== undefined
      ? [change]
      : [
          change,
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: { markerRevision },
          },
        ];
  };

  const projectChange = (mutation: ChatCoreMutation): ChatStateChange => {
    switch (mutation.type) {
      case 'tab.created': {
        const tab =
          typeof options === 'number'
            ? undefined
            : options.snapshot?.tabsFile?.tabs.find(
                (candidate) => candidate.id === mutation.tab.id,
              );
        return {
          type: 'tab.upserted',
          tab:
            tab &&
            tab.trackedPlanImplementation !==
              mutation.tab.trackedPlanImplementation
              ? {
                  ...mutation.tab,
                  trackedPlanImplementation: tab.trackedPlanImplementation,
                }
              : mutation.tab,
        };
      }
      case 'tab.metadata_patched': {
        const tab = snapshotTab(mutation.tabId);
        if (!tab) return mutation;
        const { patch } = mutation;
        const projectsPlan =
          'trackedPlanImplementation' in patch ||
          'trackedPlanId' in patch ||
          'turnEnds' in patch;
        if (!projectsPlan && !('modelConfig' in patch)) return mutation;
        return {
          ...mutation,
          patch: {
            ...patch,
            ...('modelConfig' in patch
              ? { modelConfig: tab.modelConfig ?? null }
              : {}),
            ...(projectsPlan
              ? {
                  trackedPlanImplementation:
                    tab.trackedPlanImplementation ?? null,
                }
              : {}),
          },
        };
      }
      case 'tab.removed':
        return mutation;
      case 'tab.order_changed':
        return mutation;
      case 'tab.active_changed':
        return mutation;
      case 'message.upserted':
        return mutation;
      case 'message.removed':
        return mutation;
      case 'messages.replaced':
        return mutation;
      case 'pending_question.upserted':
        return mutation;
      case 'pending_question.removed':
        return mutation;
      case 'runtime.patched':
        return {
          ...mutation,
          runtime: projectChatRuntime(
            runtimeByChatId?.[mutation.chatId] ?? mutation.runtime,
          ),
        };
      case 'archive.upserted':
        return {
          type: 'archive.upserted',
          archive: summarizeArchive(mutation.entry, now),
        };
      case 'archive.removed':
        return mutation;
      case 'archive.read_state_changed':
        return mutation;
    }
  };

  const changes = mutations.flatMap((mutation): ChatStateChange[] =>
    withMarkerRevision(projectChange(mutation)),
  );
  for (const chatId of markerRaised ?? []) {
    const markerRevision = snapshotTab(chatId)?.markerRevision;
    if (
      markerRevision === undefined ||
      changes.some((change) =>
        change.type === 'tab.upserted'
          ? change.tab.id === chatId &&
            change.tab.markerRevision === markerRevision
          : change.type === 'tab.metadata_patched' &&
            change.tabId === chatId &&
            change.patch.markerRevision === markerRevision,
      )
    )
      continue;
    changes.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { markerRevision },
    });
  }
  return changes;
}

export function chatStateCommitTabDelta(commit: ChatStateCommit): {
  changedTabIds: Set<string>;
  removedTabIds: Set<string>;
} {
  const changedTabIds = new Set<string>();
  const removedTabIds = new Set<string>();
  for (const mutation of commit.record.mutations) {
    switch (mutation.type) {
      case 'tab.created':
        changedTabIds.add(mutation.tab.id);
        break;
      case 'tab.metadata_patched':
        changedTabIds.add(mutation.tabId);
        break;
      case 'message.upserted':
      case 'message.removed':
      case 'messages.replaced':
      case 'runtime.patched':
        changedTabIds.add(mutation.chatId);
        break;
      case 'pending_question.upserted':
        changedTabIds.add(mutation.question.chatId);
        break;
      case 'pending_question.removed':
        changedTabIds.add(mutation.chatId);
        break;
      case 'tab.removed':
        changedTabIds.delete(mutation.tabId);
        removedTabIds.add(mutation.tabId);
        break;
      default:
        break;
    }
  }
  return { changedTabIds, removedTabIds };
}

export function chatStateChangedEventFromCommit(
  commit: ChatStateCommit,
  eventId: string,
  toArchivedSummary: ArchivedChatSummarizer,
  changedTabIds: ReadonlySet<string> = chatStateCommitTabDelta(commit)
    .changedTabIds,
): ChatStateChangedEvent {
  const transcriptResetChatIds =
    commit.transcriptResets === undefined
      ? new Set(
          commit.record.mutations.flatMap((mutation) =>
            mutation.type === 'messages.replaced' ||
            mutation.type === 'message.removed'
              ? [mutation.chatId]
              : [],
          ),
        )
      : new Set(commit.transcriptResets);
  const event: ChatStateChangedEvent = {
    schemaVersion: 1,
    eventId,
    occurredAt: commit.record.occurredAt,
    projectId: commit.projectId,
    worktreeId: commit.worktreeId,
    baseRevision: commit.baseRevision,
    revision: commit.revision,
    changes: [
      ...projectChatStateChanges(commit.record.mutations, {
        snapshot: commit.state,
        toArchivedSummary,
        ...(commit.markerRaisedChatIds
          ? { markerRaisedChatIds: commit.markerRaisedChatIds }
          : {}),
      }),
      ...(commit.cardChanges ?? []),
      ...(commit.initiatedChanges ?? []),
      ...commit.state.tabsFile.tabs.flatMap((tab) =>
        tab.transcript && changedTabIds.has(tab.id)
          ? [
              {
                type: 'transcript.updated' as const,
                chatId: tab.id,
                transcript: tab.transcript,
                reset: transcriptResetChatIds.has(tab.id),
              },
            ]
          : [],
      ),
    ],
  };
  if (event.changes.length === 0)
    for (const tab of commit.state.tabsFile.tabs)
      if (tab.transcript && commit.advancedChatIds?.includes(tab.id))
        event.changes.push({
          type: 'transcript.updated',
          chatId: tab.id,
          transcript: tab.transcript,
          reset: false,
        });
  return event;
}

export const CHAT_TURN_OUTCOME_LIMIT = 8;

export function chatTurnOutcomes(
  tab: PersistedChatTab,
): NonNullable<CoreChatTabFacts['turnOutcomes']> {
  const latest = new Map<string, { outcome: string; settledAt: number }>();
  for (const row of tab.inputDelivery?.rows ?? [])
    for (const attempt of row.attempts) {
      const turnId = attempt.rootUserMessageId;
      if (turnId === undefined || attempt.turnOutcome === undefined) continue;
      const settledAt = attempt.turnSettledAt ?? attempt.createdAt;
      const current = latest.get(turnId);
      if (current === undefined || settledAt >= current.settledAt)
        latest.set(turnId, { outcome: attempt.turnOutcome, settledAt });
    }
  return [...latest]
    .map(([turnId, { outcome, settledAt }]) => ({
      turnId,
      outcome,
      settledAt,
    }))
    .sort((left, right) => right.settledAt - left.settledAt)
    .slice(0, CHAT_TURN_OUTCOME_LIMIT);
}

export const CHAT_WATCHER_INPUT_LIMIT = 32;

export function chatWatcherInputs(
  tab: PersistedChatTab,
  limit = CHAT_WATCHER_INPUT_LIMIT,
): CoreChatWatcherInputs {
  const ordered = (tab.inputDelivery?.rows ?? [])
    .map((row, index) => ({ row, index }))
    .sort(
      (left, right) =>
        left.row.createdAt - right.row.createdAt || left.index - right.index,
    );
  const first = ordered[0]?.row;
  const attempt = first?.attempts.find(
    (entry) =>
      entry.rootUserMessageId === first.id &&
      (entry.admittedAt !== undefined || entry.pickedUpAt !== undefined),
  );
  const marker = tab.newChatStartedWatcherFiredAt;
  const markerAt = marker === undefined ? Number.NaN : Date.parse(marker);
  const start =
    first && attempt
      ? {
          inputId: first.id,
          occurredAt: Number.isNaN(markerAt)
            ? (attempt.admittedAt ?? first.createdAt)
            : markerAt,
        }
      : null;
  const rows = ordered
    .slice(-limit)
    .reverse()
    .map(({ row }) => ({
      inputId: row.id,
      acceptedAt: row.createdAt,
      settled: row.attempts.flatMap((entry) =>
        entry.rootUserMessageId === row.id &&
        entry.turnOutcome !== undefined &&
        entry.turnSettledAt !== undefined
          ? [{ outcome: entry.turnOutcome, settledAt: entry.turnSettledAt }]
          : [],
      ),
    }));
  return { start, rows, truncated: ordered.length > limit };
}

export function chatQueuedInputs(
  runtime: Pick<ChatRuntimeState, 'queuedMessages'>,
): Array<{ queueId: string; inputId: string }> {
  return (runtime.queuedMessages ?? []).flatMap((message) =>
    isInternalChatRequest(message.request) ||
    message.request.userMessageId === undefined
      ? []
      : [{ queueId: message.id, inputId: message.request.userMessageId }],
  );
}

const HOST_ATTACHMENT_FIELDS = [
  'attachmentPaths',
  'attachmentPromptContexts',
] as const;

function namesHostFiles(message: object): boolean {
  const filled = (value: unknown): boolean =>
    Array.isArray(value) && value.length > 0;
  const blocks: unknown = Reflect.get(message, 'blocks');
  return (
    HOST_ATTACHMENT_FIELDS.some((field) =>
      filled(Reflect.get(message, field)),
    ) ||
    (Array.isArray(blocks) &&
      blocks.some(
        (block: unknown) =>
          typeof block === 'object' &&
          block !== null &&
          Reflect.get(block, 'type') === 'file_references' &&
          filled(Reflect.get(block, 'references')),
      ))
  );
}

export function portableTranscriptRows<
  Message extends {
    id: string;
    role: string;
    timestamp: number;
    hidden?: boolean;
  },
>(
  page: {
    messages: Message[];
    before?: number;
    view?: 'turns';
    messageOrdinals?: Record<string, number>;
  },
  primaryRaw: boolean,
): {
  messages: Array<Message & { hasAttachments?: true }>;
  messageOrdinals?: Record<string, number>;
  hiddenUserMessages?: { ordinal: number; timestamp: number }[];
} {
  const messages = page.messages
    .filter((message) => !message.hidden)
    .map((message): Message & { hasAttachments?: true } =>
      namesHostFiles(message) ? { ...message, hasAttachments: true } : message,
    );
  if (messages.length === page.messages.length) return { messages };
  if (page.view === 'turns') {
    const hiddenUserMessages = page.messages.flatMap((message) => {
      const ordinal = page.messageOrdinals?.[message.id];
      return message.hidden && message.role === 'user' && ordinal !== undefined
        ? [{ ordinal, timestamp: message.timestamp }]
        : [];
    });
    return hiddenUserMessages.length > 0
      ? { messages, hiddenUserMessages }
      : { messages };
  }
  if (!primaryRaw) return { messages };
  const start = page.before ?? 0;
  return {
    messages,
    messageOrdinals: Object.fromEntries(
      page.messages.map((message, position) => [message.id, start + position]),
    ),
  };
}

export function withoutTurnFiles(
  summary: TranscriptTurnSummary,
): TranscriptTurnSummary {
  const { files, ...turn } = summary;
  void files;
  if (turn.continuations)
    turn.continuations = Object.fromEntries(
      Object.entries(turn.continuations).map(([id, entry]) => {
        const { files: localFiles, ...continuation } = entry;
        void localFiles;
        return [id, continuation];
      }),
    );
  return turn;
}

function withoutField<T extends object, K extends keyof T>(
  value: T,
  key: K,
): Omit<T, K> {
  const portable = { ...value };
  Reflect.deleteProperty(portable, key);
  return portable;
}

interface TranscriptProjection {
  imageParts(
    block: Extract<PersistedChatBlock, { type: 'image' }>,
  ): string[] | undefined;
  displayPath(path: string): string;
  window(value: NonNullable<PersistedChatTab['transcriptWindow']>): object;
}

function projectBlock(
  block: PersistedChatBlock,
  transcript?: TranscriptProjection,
): object | null {
  if (block.type === 'mcp_activation') {
    const record = readMcpActivationRecord(block.record);
    return record ? { type: 'mcp_activation', record } : null;
  }
  if (block.type === 'session_restart_info') return null;
  if (block.type === 'image') {
    const image = withoutField(block, 'path');
    Reflect.deleteProperty(image, 'generatedImageParts');
    const parts = transcript?.imageParts(block);
    return parts ? { ...image, generatedImageParts: parts } : image;
  }
  if (block.type === 'file_references')
    return {
      ...block,
      references: block.references.map(
        ({ absolutePath, displayPath, ...reference }) => {
          void absolutePath;
          return transcript
            ? { ...reference, displayPath: transcript.displayPath(displayPath) }
            : reference;
        },
      ),
    };
  if (block.type === 'compaction_info')
    return withoutField(block, 'transcriptPath');
  if (block.type === 'revert_info')
    return withoutField(block, 'attachmentPath');
  return block;
}

const PORTABLE_TAB_FIELDS = [
  'title',
  'customTitle',
  'description',
  'fileViewMode',
  'pinned',
  'readOnly',
  'planMode',
  'approvalMode',
  'thinkingLevel',
  'thinkingLevelExplicit',
  'model',
  'modelExplicitlyChosen',
  'providerType',
  'executionHarness',
  'executionHarnessExplicitlyChosen',
  'codexFastModeEnabled',
  'modelConfig',
  'interfaceMode',
  'unread',
  'hasOutstandingProposal',
  'latestRevisionNumber',
  'proposalMode',
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'autoArchive',
  'lastAcceptedUserMessageId',
] as const satisfies readonly (keyof ChatTabMetadataPatch)[];

function pickPortableTabFields(
  value: Partial<Record<(typeof PORTABLE_TAB_FIELDS)[number], unknown>> &
    Pick<ChatTabMetadataPatch, 'staleSessionDetected'> & {
      readonly inputDelivery?: unknown;
    },
): Record<string, unknown> {
  const portable: Record<string, unknown> = {};
  const stale = value.staleSessionDetected;
  if (stale !== undefined)
    portable.staleSessionDetected = stale && {
      droppedMessageText: stale.droppedMessageText,
      ...(stale.droppedInputMode && {
        droppedInputMode: stale.droppedInputMode,
      }),
    };
  if (Object.prototype.hasOwnProperty.call(value, 'inputDelivery'))
    portable.undeliveredInputs = projectUndeliveredInputs(value.inputDelivery);
  for (const key of PORTABLE_TAB_FIELDS)
    if (Object.prototype.hasOwnProperty.call(value, key))
      portable[key] = value[key];
  return portable;
}

function shownFileFields(
  value: Pick<ChatTabMetadataPatch, 'filePath' | 'fileDiffContext'>,
): Record<string, unknown> {
  return {
    ...(value.filePath === undefined ? {} : { filePath: value.filePath }),
    ...(value.fileDiffContext === undefined
      ? {}
      : { fileDiffContext: value.fileDiffContext }),
  };
}

function projectMessage(
  message: PersistedChatMessage,
  transcript?: TranscriptProjection,
  forDesktop = false,
): Omit<PersistedChatMessage, 'blocks'> & {
  blocks: object[];
  sessionRestart?: object;
} {
  const projected = { ...message };
  delete projected.attachmentPaths;
  delete projected.attachmentPromptContexts;
  if (!forDesktop) delete projected.scopedCaller;
  delete projected.writtenByPerson;
  delete projected.voiceHandoff;
  delete projected.continuesAutomated;
  if (message.hidden) return { ...projected, blocks: [] };
  const restart = message.blocks.find(
    (block) => block.type === 'session_restart_info',
  );
  return {
    ...projected,
    ...(restart && { sessionRestart: withoutField(restart, 'type') }),
    blocks: message.blocks.flatMap((block) => {
      const portable = projectBlock(block, transcript);
      return portable ? [portable] : [];
    }),
  };
}

function initiatedStandIn(
  change: Extract<ChatStateChange, { type: 'chat.initiated' }>,
): Extract<ChatStateChange, { type: 'tab.metadata_patched' }> {
  return { type: 'tab.metadata_patched', tabId: change.chatId, patch: {} };
}

export function legacyChatStateEvent(
  event: ChatStateChangedEvent,
): ChatStateChangedEvent {
  if (!event.changes.some((change) => change.type === 'chat.initiated'))
    return event;
  return {
    ...event,
    changes: event.changes.map((change) =>
      change.type === 'chat.initiated' ? initiatedStandIn(change) : change,
    ),
  };
}

export function projectPortableChatEvent(
  event: ChatStateChangedEvent,
  initiated: boolean,
  transcript?: TranscriptProjection,
  fileTabs = false,
): object {
  const project = (message: PersistedChatMessage): object =>
    projectMessage(message, transcript, fileTabs);
  return {
    ...event,
    changes: event.changes.map((change) => {
      if (change.type === 'delegation.card_state_updated') return change;
      if (change.type === 'tab.upserted')
        return {
          ...change,
          tab: {
            ...pickPortableTabFields(change.tab),
            id: change.tab.id,
            title: change.tab.title,
            createdAt: change.tab.createdAt,
            ...(change.tab.kind === undefined ? {} : { kind: change.tab.kind }),
            ...(change.tab.filePath === '' ? { filePath: '' } : {}),
            ...(transcript && change.tab.transcriptWindow
              ? {
                  transcriptLoaded: change.tab.transcriptLoaded,
                  transcriptWindow: transcript.window(
                    change.tab.transcriptWindow,
                  ),
                }
              : {}),
            messages: change.tab.messages.map(project),
            ...(fileTabs && change.tab.kind === 'file'
              ? shownFileFields(change.tab)
              : {}),
          },
        };
      if (change.type === 'tab.metadata_patched')
        return {
          ...change,
          patch: {
            ...pickPortableTabFields(change.patch),
            ...(fileTabs ? shownFileFields(change.patch) : {}),
          },
        };
      if (change.type === 'message.upserted')
        return { ...change, message: project(change.message) };
      if (change.type === 'messages.replaced')
        return {
          ...change,
          messages: change.messages.map(project),
        };
      if (change.type === 'chat.initiated')
        return initiated ? change : initiatedStandIn(change);
      if (change.type === 'runtime.patched') {
        const runtime = projectChatRuntime(change.runtime);
        delete runtime.queuedMessages;
        delete runtime.turn;
        return { ...change, runtime };
      }
      if (change.type === 'pending_question.upserted')
        return {
          ...change,
          question: withoutField(change.question, 'remoteAnswerTurnId'),
        };
      return change;
    }),
  };
}
