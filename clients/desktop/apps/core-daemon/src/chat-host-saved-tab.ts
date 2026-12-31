import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { DaemonChatFileRef } from './chat-host-file-roots';
import {
  CORE_CHAT_SAVED_ENTRIES_MAX,
  CORE_CHAT_SAVED_MEMORY_FACTS_MAX,
  CORE_CHAT_SAVED_TURNS_MAX,
  CoreChatSavedTabSchema,
  type CoreChatSavedTab,
} from '@canopy/protocol/canopy-core';

type PersistedTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

const SAVED = CoreChatSavedTabSchema.shape;

interface Check<Value> {
  safeParse(
    value: unknown,
  ): { success: true; data: Value } | { success: false };
}

function readable<Value>(
  check: Check<Value>,
  value: unknown,
): Value | undefined {
  const parsed = check.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readableRecord<Value>(
  check: Check<Value> & { readonly shape: Record<string, Check<unknown>> },
  value: unknown,
): Value | undefined {
  if (!isRecord(value)) return undefined;
  return readable(
    check,
    Object.fromEntries(
      Object.entries(check.shape).flatMap(([key, member]) => {
        const parsed = member.safeParse(value[key]);
        return parsed.success ? [[key, parsed.data]] : [];
      }),
    ),
  );
}

function newestEntries<Entry>(
  stored: unknown,
  max: number,
  entry: Check<Entry>,
  row: (key: string, value: unknown) => object | undefined,
): Entry[] | undefined {
  if (!isRecord(stored)) return undefined;
  const kept: Entry[] = [];
  for (const [key, value] of Object.entries(stored).reverse()) {
    if (kept.length === max) break;
    const read = readable(entry, row(key, value));
    if (read !== undefined) kept.push(read);
  }
  return kept.length === 0 ? undefined : kept.reverse();
}

const byTurn = (userMessageId: string, value: unknown): object | undefined =>
  isRecord(value) ? { ...value, userMessageId } : undefined;

const FILE = SAVED.file.unwrap();
const MEMORY = SAVED.memoryByMessageId.unwrap().element;

function memoryRow(userMessageId: string, value: unknown): object | undefined {
  if (!isRecord(value) || !Array.isArray(value.facts)) return undefined;
  const facts = value.facts
    .slice(0, CORE_CHAT_SAVED_MEMORY_FACTS_MAX)
    .flatMap((fact: unknown) => {
      const read = readableRecord(MEMORY.shape.facts.element, fact);
      return read === undefined ? [] : [read];
    });
  return readableRecord(MEMORY, { ...value, facts, userMessageId });
}

export function projectSavedTab(
  tab: PersistedTab,
  forDesktop: boolean,
  fileRef?: DaemonChatFileRef,
): CoreChatSavedTab {
  const saved: CoreChatSavedTab = {
    pinned: readable(SAVED.pinned, tab.pinned),
    retainedCodexSpeed: readable(
      SAVED.retainedCodexSpeed,
      tab.retainedCodexSpeed,
    ),
    importedFrom: readable(SAVED.importedFrom, tab.importedFrom),
    interruptedTurns: newestEntries(
      tab.interruptedTurns,
      CORE_CHAT_SAVED_TURNS_MAX,
      SAVED.interruptedTurns.unwrap().element,
      byTurn,
    ),
    turnEnds: newestEntries(
      tab.turnEnds,
      CORE_CHAT_SAVED_TURNS_MAX,
      SAVED.turnEnds.unwrap().element,
      byTurn,
    ),
    autoRoutedModels: newestEntries(
      tab.autoRoutedModels,
      CORE_CHAT_SAVED_ENTRIES_MAX,
      SAVED.autoRoutedModels.unwrap().element,
      (userMessageId, model) => ({ userMessageId, model }),
    ),
    agentUsage: newestEntries(
      tab.agentUsage,
      CORE_CHAT_SAVED_ENTRIES_MAX,
      SAVED.agentUsage.unwrap().element,
      (toolUseId, value) =>
        isRecord(value) ? { ...value, toolUseId } : undefined,
    ),
    sharedRun: readableRecord(SAVED.sharedRun.unwrap(), tab.sharedRun),
    lastAcceptedUserMessageId: readable(
      SAVED.lastAcceptedUserMessageId,
      tab.lastAcceptedUserMessageId,
    ),
    unacceptedTurnEnds: newestEntries(
      tab.unacceptedTurnEnds,
      CORE_CHAT_SAVED_TURNS_MAX,
      SAVED.unacceptedTurnEnds.unwrap().element,
      (userMessageId, outcome) => ({ userMessageId, outcome }),
    ),
    forkedFrom: readableRecord(SAVED.forkedFrom.unwrap(), tab.forkedFrom),
    memoryByMessageId: forDesktop
      ? newestEntries(
          tab.memoryByMessageId,
          CORE_CHAT_SAVED_TURNS_MAX,
          MEMORY,
          memoryRow,
        )
      : undefined,
    claudeConnectorAvailability: readable(
      SAVED.claudeConnectorAvailability,
      tab.claudeConnectorAvailability,
    ),
    codexContextWindow: readable(
      SAVED.codexContextWindow,
      tab.modelConfig?.contextWindow,
    ),
    role: readable(SAVED.role, tab.role),
    unreadMarkedManually:
      tab.unread === true
        ? readable(SAVED.unreadMarkedManually, tab.unreadMarkedManually)
        : undefined,
    attentionDismissedAt: readable(
      SAVED.attentionDismissedAt,
      tab.attentionDismissedAt,
    ),
    markerRevision: readable(SAVED.markerRevision, tab.markerRevision),
    autoArchive: readable(SAVED.autoArchive, tab.autoArchive),
    automaticTitleState: readable(
      SAVED.automaticTitleState,
      tab.automaticTitleState,
    ),
    proposalMode: readable(SAVED.proposalMode, tab.proposalMode),
    thinkingLevelExplicit: readable(
      SAVED.thinkingLevelExplicit,
      tab.thinkingLevelExplicit,
    ),
    executionHarnessExplicitlyChosen: readable(
      SAVED.executionHarnessExplicitlyChosen,
      tab.executionHarnessExplicitlyChosen,
    ),
    claudeTerminal: forDesktop
      ? readableRecord(SAVED.claudeTerminal.unwrap(), tab.claudeTerminal)
      : undefined,
    file:
      forDesktop && tab.kind === 'file'
        ? {
            fileRef,
            empty:
              tab.filePath === undefined || tab.filePath === ''
                ? true
                : undefined,
            viewMode:
              tab.fileViewMode === 'diff'
                ? undefined
                : readable(FILE.shape.viewMode, tab.fileViewMode),
          }
        : undefined,
  };
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) Reflect.deleteProperty(saved, key);
  return saved;
}
