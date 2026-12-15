import type { TranscriptTurnSummary } from '@canopy/agent-transcript/transcript-storage';
import { readMcpActivationRecord } from '@canopy/protocol/mcp-servers';
import { isInternalChatRequest } from '@canopy/agent-transcript/chat-state/internal-chat-row';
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
import { isVisibleOutputRow } from './chat-markers';
import type { ChatStateCommit } from './chat-state-contracts';
import type { CanonicalChatState } from './chat-state-reducer';

/*
 * CAN-9199 S26: the chat event projections Electron main's ChatStateService
 * and `core.chat.events`, and the daemon chat host's `core.chat.events`,
 * share. Pure: no Electron, no I/O. A committed batch becomes a
 * `ChatStateChangedEvent` (`chatStateChangedEventFromCommit`), and that event
 * becomes a portable stream item (`projectPortableChatEvent`).
 */

/**
 * The host's archive summary (restore window, provider): Electron main's
 * `lib/chat-archives`, the daemon's chat host ports. Injected, so this module
 * reaches no host port.
 */
export type ArchivedChatSummarizer = (
  entry: ArchivedChatEntry,
  now: number,
) => ArchivedChatSummary;

type ChatStateProjectionOptions =
  | number
  | {
      now?: number;
      /** Needed only for `archive.upserted`; without it that mutation throws. */
      toArchivedSummary?: ArchivedChatSummarizer;
      snapshot?: Pick<CanonicalChatState, 'runtimeByChatId'> &
        Partial<Pick<CanonicalChatState, 'tabsFile'>>;
      /** Chats the commit raised; others get no marker-only patch. */
      markerRaisedChatIds?: readonly string[];
    };

/** Project private queue rows out of runtime state sent to outward consumers. */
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

/**
 * CAN-10128: a chat tab's stored message count, the one count both chat
 * hosts and Electron main's empty-chat reuse read.
 */
export function chatTabMessageCount(tab: PersistedChatTab): number {
  return (
    tab.transcript?.messageCount ??
    tab.transcript?.committedMessageCount ??
    tab.messages.length
  );
}

/**
 * CAN-10126: the chat row facts `core.chat.snapshot.get` carries on a chat
 * tab, from the one reduction Electron main's adapter, the daemon chat host
 * and the legacy chat row share. Counts, flags and model ids only.
 */
export function projectChatTabFacts(tab: PersistedChatTab): CoreChatTabFacts {
  const selections = tab.pluginSelections;
  const stale = tab.staleSessionDetected;
  return {
    // CAN-10128: what an agent creation reads to reuse an empty chat.
    messageCount: chatTabMessageCount(tab),
    // CAN-10128: what the last agent response reports as its disposition.
    turnOutcomes: chatTurnOutcomes(tab),
    // CAN-10128: what App Advisor chat watchers recover from.
    watcherInputs: chatWatcherInputs(tab),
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
            // Every snapshot read projects this, so a stale record written
            // without its text must not fail the scope's read.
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

/** CAN-10126: the evidence behind a chat's runtime status, as flags. */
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
  // The reducer raises a chat's marker revision (CAN-7866) beyond what the
  // mutation names, so every push carries the committed one: other windows
  // and controllers acknowledge with it.
  const withMarkerRevision = (change: ChatStateChange): ChatStateChange[] => {
    const chatId =
      change.type === 'tab.upserted'
        ? change.tab.id
        : change.type === 'tab.metadata_patched'
          ? change.tabId
          : change.type === 'pending_question.upserted'
            ? change.question.chatId
            : // Only a visible assistant row raises the marker.
              change.type === 'message.upserted' &&
                change.message.role === 'assistant' &&
                change.message.hidden !== true
              ? change.chatId
              : // So does one a transcript replacement commits.
                change.type === 'messages.replaced' &&
                  change.messages.some(isVisibleOutputRow)
                ? change.chatId
                : // A turn's end raises it where the runtime records the end.
                  change.type === 'runtime.patched' &&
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
    // With the commit's raised chats known, they get the patch below.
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
        // The reducer merges sparse writes. Paired phones replace the entire
        // modelConfig on a push, so send this commit's value or a clear.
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
  // Each chat the commit raised gets its revision once, whichever mutation
  // raised it; a tab change that already carries it needs no patch.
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

/** The chats a commit changed or removed, as its mutations name them. */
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

/**
 * The `ChatStateChangedEvent` a committed batch publishes: the projected
 * mutations, the commit's card and initiated changes, and a
 * `transcript.updated` for each changed chat with a transcript. An advance
 * that changed nothing a window shows still carries its chat's unchanged
 * transcript descriptor, so subscribers' revision chain has no gap.
 */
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

/** CAN-10128: how many turn outcomes a chat tab's facts carry. */
export const CHAT_TURN_OUTCOME_LIMIT = 8;

/**
 * CAN-10128: the one reduction of a chat tab's turn outcomes. Rows, then each
 * row's attempts, in stored order; per root user message the attempt with the
 * greatest `turnSettledAt ?? createdAt` wins, a tie going to the later one.
 * Newest first, at most {@link CHAT_TURN_OUTCOME_LIMIT}.
 */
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

/** CAN-10128: how many ledger inputs a chat tab's watcher facts carry. */
export const CHAT_WATCHER_INPUT_LIMIT = 32;

/**
 * CAN-10128: the one reduction of the input ledger evidence App Advisor chat
 * watchers recover from, the same on every host and route.
 *
 * - `start`: the first row by `createdAt`, then stored index; on it, the
 *   first attempt in stored order rooted at that row and admitted or picked
 *   up. Its time is the stored chat-start marker when it parses, else the
 *   attempt's admission, else the row's acceptance. A first row without such
 *   an attempt (a steer) means no start.
 * - `rows`: newest `createdAt` first (ties: later stored index first), at
 *   most `limit` ({@link CHAT_WATCHER_INPUT_LIMIT} on the wire); `settled` holds the row's own
 *   rooted attempts that carry an outcome and a settle time, in stored order.
 */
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

/**
 * CAN-10128: each queued user message's queue id and user message id, the
 * one reduction both chat hosts send on a runtime record. Internal requests
 * are left out, as {@link projectChatRuntime} leaves them out.
 */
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

/**
 * CAN-10128: the one hidden-row rule of a portable transcript page, shared
 * by Electron main's read adapter and the daemon. Hidden rows stay on the
 * host. A primary raw page (no view, no delegation target) that dropped one
 * names every row's raw ordinal, so a reader can tell the gap from a short
 * page; the turn view already keeps its ordinals.
 */
export function portableTranscriptRows<
  Message extends { id: string; hidden?: boolean },
>(
  page: { messages: Message[]; before?: number },
  primaryRaw: boolean,
): { messages: Message[]; messageOrdinals?: Record<string, number> } {
  const messages = page.messages.filter((message) => !message.hidden);
  if (!primaryRaw || messages.length === page.messages.length)
    return { messages };
  const start = page.before ?? 0;
  return {
    messages,
    messageOrdinals: Object.fromEntries(
      page.messages.map((message, position) => [message.id, start + position]),
    ),
  };
}

// The legacy desktop capture retains the original summaries. Copy both
// levels before dropping file paths, aliases and ordered file evidence.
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

// Host-specific projections used by the daemon's transcript reads and events.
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
  if (block.type === 'image') {
    const image = withoutField(block, 'path');
    // Only the publishing host can establish a generated image reference.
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

// Allowlist: host-neutral scalar tab metadata. Other tab fields can carry host
// paths or host-only state (approval rules, stale-session file references).
const PORTABLE_TAB_FIELDS = [
  'title',
  'customTitle',
  'description',
  'fileViewMode',
  'pinned',
  'planMode',
  'approvalMode',
  'thinkingLevel',
  'thinkingLevelExplicit',
  'model',
  'modelSelectionMode',
  'modelExplicitlyChosen',
  'providerType',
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
  value: Partial<Record<(typeof PORTABLE_TAB_FIELDS)[number], unknown>>,
): Record<string, unknown> {
  const portable: Record<string, unknown> = {};
  for (const key of PORTABLE_TAB_FIELDS)
    if (Object.prototype.hasOwnProperty.call(value, key))
      portable[key] = value[key];
  return portable;
}

function projectMessage(
  message: PersistedChatMessage,
  transcript?: TranscriptProjection,
): Omit<PersistedChatMessage, 'blocks'> & { blocks: object[] } {
  const projected = { ...message };
  delete projected.attachmentPaths;
  delete projected.attachmentPromptContexts;
  // Hidden messages are host-only orchestration input; keep identity, drop content.
  if (message.hidden) return { ...projected, blocks: [] };
  return {
    ...projected,
    blocks: message.blocks.flatMap((block) => {
      const portable = projectBlock(block, transcript);
      return portable ? [portable] : [];
    }),
  };
}

// Revision 4's `chat.initiated` (CAN-4174). A subscription that didn't ask for
// revision 4 gets the change that stands in for it, as revision 3 does for
// `sandbox.changed`: an empty patch that changes nothing and keeps the batch,
// and its revision, whole.
function initiatedStandIn(
  change: Extract<ChatStateChange, { type: 'chat.initiated' }>,
): Extract<ChatStateChange, { type: 'tab.metadata_patched' }> {
  return { type: 'tab.metadata_patched', tabId: change.chatId, patch: {} };
}

/**
 * The event for the legacy `chat:state-changed` push, which remote
 * controllers also receive, with the revision 4 stand-in in place of every
 * `chat.initiated`. An event without one is returned as is.
 */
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

/**
 * The portable `core.chat.events` item body for a committed batch: host paths,
 * hidden content, host-only tab fields, queued bodies and turn state left
 * out. With `initiated`, `chat.initiated` changes stay (revision 4); without,
 * each becomes its stand-in. Validate against the stream item schema.
 */
export function projectPortableChatEvent(
  event: ChatStateChangedEvent,
  initiated: boolean,
  transcript?: TranscriptProjection,
): object {
  const project = (message: PersistedChatMessage): object =>
    projectMessage(message, transcript);
  return {
    ...event,
    changes: event.changes.map((change) => {
      // Already portable; no host-path projection or synthetic message.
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
            ...(transcript && change.tab.transcriptWindow
              ? {
                  transcriptLoaded: change.tab.transcriptLoaded,
                  transcriptWindow: transcript.window(
                    change.tab.transcriptWindow,
                  ),
                }
              : {}),
            messages: change.tab.messages.map(project),
          },
        };
      if (change.type === 'tab.metadata_patched')
        return { ...change, patch: pickPortableTabFields(change.patch) };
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
      return change;
    }),
  };
}
