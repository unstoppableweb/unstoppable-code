import { isAbsolute, join } from 'node:path';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { isCodexSpeed, withCodexSpeed } from '@canopy/protocol/codex-speed';
import {
  CoreChatTranscriptPageResultSchema,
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
import {
  isPersistedChatBlock,
  isPersistedChatMessage,
} from '../lib/persisted-chat-message-validation';

type Snapshot = CanopyQueryResult<'core.chat.snapshot.get'>;

/** The archive list row a snapshot archive describes. */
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

// The daemon returns metadata. As with an evicted tab the renderer loads
// messages through transcript.page, including for the initially active tab.
function unloadedTab(tab: Snapshot['tabs']['items'][number]): PersistedChatTab {
  const { settings, facts } = tab;
  const provider = settings?.providerId ?? tab.providerId;
  return {
    id: tab.chatId,
    kind: tab.kind,
    title: tab.storedTitle ?? tab.title,
    customTitle: settings?.customTitle ?? undefined,
    description: facts?.description,
    createdAt: tab.createdAt,
    readOnly: tab.readOnly,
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
    modelConfig: isCodexSpeed(settings?.speed)
      ? withCodexSpeed({}, settings.speed)
      : undefined,
    modelSelectionMode:
      settings?.modelSelectionMode === 'auto' ? 'auto' : undefined,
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
    aiCreditsNoBillingSource: tab.noBillingSource,
    aiCreditsRefusedInputs: tab.refusedInputs,
  };
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => typeof item === 'string')
  );
}

/** One stored question, as the daemon's chat stores it (`McpQuestion`). */
function isDaemonQuestionItem(value: unknown): value is McpQuestion {
  return (
    record(value) &&
    typeof value.question === 'string' &&
    isStringArray(value.options) &&
    (value.id === undefined || typeof value.id === 'string')
  );
}

/**
 * CAN-6995: the snapshot's unanswered questions as the tabs file stores them,
 * so a question settlement reads them through this port as it did through
 * main's chat state. A row that isn't one refuses the whole read: settling
 * as if the chat had no questions would skip its remote-answer refusal.
 */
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

export function daemonChatSnapshot(snapshot: Snapshot): ChatStateSnapshot {
  const { workspaceId: projectId, worktreeId, revision, tabs } = snapshot;
  // A chat whose questions the daemon couldn't read refuses the read too, as
  // a malformed row does: main's state has no place to say "unread" (CAN-7865).
  if ((snapshot.unreadQuestionChatIds ?? []).length > 0) unreadable();
  const pendingQuestions = daemonPendingQuestions(snapshot.pendingQuestions);
  return {
    schemaVersion: 1,
    projectId,
    worktreeId,
    revision,
    tabsFile: {
      version: 1,
      revision,
      activeTabId: tabs.activeTabId,
      tabs: tabs.items.map(unloadedTab),
      ...(pendingQuestions ? { pendingQuestions } : {}),
    },
    archives: snapshot.archives.map(archivedChatSummaryFromSnapshot),
    runtimeByChatId: Object.fromEntries(
      Object.entries(snapshot.runtimeByChatId).map(
        ([id, { status, queuedMessageIds, lastActivityAt }]) => [
          id,
          { status, queuedMessageIds, lastActivityAt },
        ],
      ),
    ),
    queue: snapshot.queue.map(({ chatId, entries }) => ({
      projectId,
      worktreeId,
      chatId,
      queue: entries.map(
        ({ id, origin, enqueuedAtMs, revision: entryRevision, text }) => ({
          id,
          origin,
          enqueuedAtMs,
          revision: entryRevision,
          text: text ?? '',
        }),
      ),
    })),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unreadable(): never {
  throw canopyInternalError('The daemon returned an invalid chat transcript.');
}

// The local preview handler still checks the real root and screens the bytes
// when the renderer opens this image. Never accept a path from the wire.
function generatedImagePath(parts: unknown): string {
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

// Forked tabs carry their transcript in the live batch. Only the legacy
// capture gets host paths. The original frame must stay portable for replay.
export function daemonLegacyChatEvent(
  event: ChatStateChangedEvent,
): ChatStateChangedEvent {
  const restore = (message: PersistedChatMessage): PersistedChatMessage => ({
    ...message,
    blocks: message.blocks.map((block) =>
      block.type === 'image' || block.type === 'file_references'
        ? blockFromWire(block)
        : block,
    ),
  });
  return {
    ...event,
    changes: event.changes.map((change) => {
      switch (change.type) {
        case 'tab.upserted':
          return {
            ...change,
            tab: {
              ...change.tab,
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

// The portable schema intentionally leaves block and turn contents unknown.
// Reconstruct only generated images. Other stripped paths stay empty.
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
