import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import {
  type CopiedChatTab,
  stripPendingBind,
} from './remote-turn-pending-bind';
import type {
  ChatCoreMutation,
  ChatRuntimeState,
  PersistedChatTab,
  PersistedPendingQuestion,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { CanonicalChatState } from '../services/chat-state-reducer';

type UserMessageSource = NonNullable<PersistedChatMessage['userMessageSource']>;
type TurnState = NonNullable<ChatRuntimeState['turn']>;

const CONTINUATION_SOURCES: ReadonlySet<UserMessageSource> = new Set([
  'auto_resume',
  'deferred_tools_reload',
  'immediate_turn_restart',
  'watcher',
  'hook',
]);

function isOwnInput(message: PersistedChatMessage): boolean {
  return (
    message.role === 'user' &&
    message.hidden !== true &&
    message.cancelled !== true &&
    message.parentToolUseId === undefined &&
    message.parentBlockId === undefined &&
    message.delegationAuthor === undefined &&
    message.watcherFired === undefined &&
    message.autoResume === undefined &&
    (message.userMessageSource === undefined ||
      !CONTINUATION_SOURCES.has(message.userMessageSource))
  );
}

export function remoteAnswerTurn(
  runtime: ChatRuntimeState | undefined,
): Pick<PersistedPendingQuestion, 'remoteAnswerTurnId'> {
  const id = runtime?.turn?.current?.id ?? runtime?.activeTurn?.userMessageId;
  return { remoteAnswerTurnId: id ?? 'unknown-turn' };
}

export function planRemoteAnswer(
  current: CanonicalChatState,
  chatId: string,
  requestId: string,
): ChatCoreMutation[] | undefined {
  return current.tabsFile.tabs.some((tab) => tab.id === chatId)
    ? [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: { remoteTurnLatch: `answer:${requestId}` },
        },
      ]
    : undefined;
}

type TurnRecord = NonNullable<TurnState['current']>;

function startedItsTurn(message: PersistedChatMessage): boolean {
  if (!Array.isArray(message.blocks)) return false;
  for (const block of message.blocks) {
    if (block.type !== 'text' || !('steering' in block)) continue;
    const steering: unknown = block.steering;
    if (
      typeof steering !== 'object' ||
      steering === null ||
      !('startsTurn' in steering) ||
      steering.startsTurn !== true
    )
      return false;
  }
  return true;
}

function firstInput(record: TurnRecord | undefined): string | undefined {
  return record?.userMessageId ?? record?.inputIds?.[0];
}

function newlyBoundTurn(
  previous: TurnState | undefined,
  next: TurnState | undefined,
): { record: TurnRecord; input: string } | undefined {
  for (const record of [next?.current, next?.lastEnded]) {
    const input = firstInput(record);
    if (record === undefined || input === undefined) continue;
    const prior = [previous?.current, previous?.lastEnded].find(
      (candidate) => candidate?.id === record.id,
    );
    if (prior !== undefined && firstInput(prior) !== undefined) continue;
    if (prior === undefined && previous?.endedTurnIds.includes(record.id))
      continue;
    return { record, input };
  }
  return undefined;
}

function reexecutes(
  record: TurnRecord,
  input: string,
  previous: TurnState | undefined,
  tab: PersistedChatTab | undefined,
): boolean {
  if (record.origin === 'restart' || record.spawnedBy?.toolsLoaded === true)
    return true;
  if (
    [previous?.current, previous?.lastEnded].some(
      (other) =>
        other !== undefined &&
        other.id !== record.id &&
        firstInput(other) === input,
    )
  )
    return true;
  return Object.entries(tab?.rootTurnInputIds ?? {}).some(
    ([turnId, inputIds]) => turnId !== record.id && inputIds[0] === input,
  );
}

export const REMOTE_TURN_LATCH_KINDS = {
  'tab.created': 'derives',
  'tab.metadata_patched': 'derives',
  'tab.removed': 'no-input',
  'tab.order_changed': 'no-input',
  'tab.active_changed': 'no-input',
  'message.upserted': 'derives',
  'message.removed': 'no-input',
  'messages.replaced': 'derives',
  'pending_question.upserted': 'derives',
  'pending_question.removed': 'no-input',
  'runtime.patched': 'derives',
  'archive.upserted': 'derives',
  'archive.removed': 'no-input',
  'archive.read_state_changed': 'no-input',
} as const satisfies Record<ChatCoreMutation['type'], 'derives' | 'no-input'>;

export interface TerminalPromptLatch {
  chatId: string;
  promptId: string;
  remote: boolean;
  startsTurn: boolean;
}

export interface TurnStartLatch {
  chatId: string;
  turnId: string;
  inputId: string;
  keepsLatch: boolean;
}

export interface RefusedRemoteAnswer {
  chatId: string;
  requestId: string;
  before: Pick<PersistedChatTab, 'remoteTurnLatch' | 'remoteTurnPendingBind'>;
  keepsLatch: boolean;
}

function steeredRemotely(
  tab: PersistedChatTab | undefined,
  firstInputId: string,
): boolean {
  const ledger = tab?.inputDelivery;
  return (
    isInputLedger(ledger) &&
    ledger.rows.some(
      (row) =>
        row.payload.remoteInput === true &&
        row.attempts.some(
          (attempt) => attempt.rootUserMessageId === firstInputId,
        ),
    )
  );
}

export function turnTookRemoteInput(
  tab: PersistedChatTab,
  firstInputId: string,
): boolean {
  if (steeredRemotely(tab, firstInputId)) return true;
  const byId = messagesById(tab);
  const message = byId === 'unknown' ? undefined : byId.get(firstInputId);
  return message === undefined
    ? tab.remoteTurnLatch !== undefined
    : message.remoteInput === true;
}

type PendingBind = NonNullable<PersistedChatTab['remoteTurnPendingBind']>;

export function clearsLatch(message: PersistedChatMessage): boolean {
  return (
    message.remoteInput !== true &&
    isOwnInput(message) &&
    startedItsTurn(message)
  );
}

function messagesOf(
  tab: PersistedChatTab | undefined,
): readonly PersistedChatMessage[] | 'unknown' {
  try {
    return tab?.messages ?? [];
  } catch {
    return 'unknown';
  }
}

function messagesById(
  tab: PersistedChatTab | undefined,
): ReadonlyMap<string, PersistedChatMessage> | 'unknown' {
  const messages = messagesOf(tab);
  if (messages === 'unknown') return 'unknown';
  const byId = new Map<string, PersistedChatMessage>();
  for (const message of messages) byId.set(message.id, message);
  return byId;
}

function newlyMarked(
  next: PersistedChatTab,
  prior: PersistedChatTab | undefined,
): string | undefined {
  const written = messagesOf(next);
  if (written === 'unknown') return undefined;
  const bound = prior?.remoteTurnPendingBind?.inputId;
  let dated = !written.some(({ id }) => id === bound);
  let before: ReadonlyMap<string, PersistedChatMessage> | 'unknown' | undefined;
  for (const message of written) {
    if (message.id === bound) dated = true;
    if (message.role !== 'user' || message.remoteInput !== true) continue;
    before ??= messagesById(prior);
    if (
      before === 'unknown'
        ? dated
        : before.get(message.id)?.remoteInput !== true
    )
      return message.id;
  }
  return undefined;
}

export function withRemoteTurnLatch(
  current: CanonicalChatState,
  mutations: readonly ChatCoreMutation[],
  terminalPrompt?: TerminalPromptLatch,
  unsentRemoteInputId?: string,
  turnStart?: TurnStartLatch,
  refusedAnswer?: RefusedRemoteAnswer,
): ChatCoreMutation[] {
  const latch = new Map<string, string | null>();
  const pending = new Map<string, PendingBind | null>();
  const setLatch = (chatId: string, value: string): void => {
    latch.set(chatId, value);
    pending.set(chatId, null);
  };
  const written = new Map<string, Map<string, PersistedChatMessage>>();
  const tab = (chatId: string): PersistedChatTab | undefined =>
    current.tabsFile.tabs.find((candidate) => candidate.id === chatId);
  const archivedTab = (chatId: string): PersistedChatTab | undefined =>
    current.archivesFile.archived.find((entry) => entry.tab.id === chatId)?.tab;
  const indexes = new Map<
    string | PersistedChatTab,
    ReadonlyMap<string, PersistedChatMessage> | 'unknown'
  >();
  const loaded = (
    chatId: string,
    messageId: string,
  ): PersistedChatMessage | undefined | 'unknown' => {
    const restored = restoredHere(chatId);
    let byId = indexes.get(restored ?? chatId);
    if (byId === undefined) {
      byId = messagesById(restored ?? tab(chatId));
      indexes.set(restored ?? chatId, byId);
    }
    return byId === 'unknown' ? 'unknown' : byId.get(messageId);
  };
  const record = (
    chatId: string,
    messages: readonly PersistedChatMessage[],
  ): void => {
    const byId = written.get(chatId) ?? new Map<string, PersistedChatMessage>();
    written.set(chatId, byId);
    for (const message of messages) {
      if (message.role !== 'user') continue;
      byId.set(message.id, message);
      if (message.remoteInput !== true || message.id === unsentRemoteInputId)
        continue;
      const before = loaded(chatId, message.id);
      if (before === 'unknown' || before?.remoteInput !== true)
        setLatch(chatId, message.id);
    }
  };
  const latchedCopy = (
    next: PersistedChatTab,
    prior: PersistedChatTab | undefined,
  ): PersistedChatTab => {
    const mark = newlyMarked(next, prior);
    const value = next.remoteTurnLatch ?? prior?.remoteTurnLatch ?? mark;
    const changes = mark !== undefined || value !== prior?.remoteTurnLatch;
    if (changes && value !== undefined) setLatch(next.id, value);
    const carried = changes ? undefined : prior?.remoteTurnPendingBind;
    if (
      value === next.remoteTurnLatch &&
      next.remoteTurnPendingBind === carried
    )
      return next;
    try {
      return {
        ...stripPendingBind(next),
        ...(value === undefined ? {} : { remoteTurnLatch: value }),
        ...(carried === undefined ? {} : { remoteTurnPendingBind: carried }),
      };
    } catch {
      return next;
    }
  };
  const sourcedCopy = (
    next: PersistedChatTab,
    sourceId: string,
  ): CopiedChatTab => {
    const copy = stripPendingBind(next);
    const source = tab(sourceId) ?? archivedTab(sourceId);
    const value =
      source === undefined || messagesOf(source) === 'unknown'
        ? (next.remoteTurnLatch ?? `copy:${sourceId}`)
        : (source.remoteTurnLatch ?? newlyMarked(next, source));
    if (value === copy.remoteTurnLatch) return copy;
    try {
      const { remoteTurnLatch: _copied, ...rest } = copy;
      void _copied;
      return value === undefined ? rest : { ...rest, remoteTurnLatch: value };
    } catch {
      return copy;
    }
  };
  const kept: ChatCoreMutation[] = [];
  const restoredHere = (chatId: string): PersistedChatTab | undefined => {
    if (tab(chatId) !== undefined || archivedTab(chatId) === undefined)
      return undefined;
    let found: PersistedChatTab | undefined;
    for (const mutation of kept)
      if (mutation.type === 'tab.created' && mutation.tab.id === chatId)
        found = mutation.tab;
    return found;
  };
  for (const mutation of mutations) {
    switch (mutation.type) {
      case 'tab.metadata_patched': {
        const {
          remoteTurnLatch,
          remoteTurnPendingBind: writerPending,
          ...patch
        } = mutation.patch;
        if (typeof remoteTurnLatch === 'string')
          setLatch(mutation.tabId, remoteTurnLatch);
        if (remoteTurnLatch === undefined && writerPending === undefined)
          kept.push(mutation);
        else if (Object.keys(patch).length > 0)
          kept.push({ ...mutation, patch });
        break;
      }
      case 'tab.created':
        kept.push({
          ...mutation,
          tab:
            mutation.transcriptSourceChatId !== undefined &&
            mutation.transcriptSourceChatId !== mutation.tab.id
              ? sourcedCopy(mutation.tab, mutation.transcriptSourceChatId)
              : latchedCopy(
                  mutation.tab,
                  tab(mutation.tab.id) ?? archivedTab(mutation.tab.id),
                ),
        });
        break;
      case 'archive.upserted':
        kept.push({
          ...mutation,
          entry: {
            ...mutation.entry,
            tab: latchedCopy(
              mutation.entry.tab,
              archivedTab(mutation.entry.tab.id) ?? tab(mutation.entry.tab.id),
            ),
          },
        });
        break;
      case 'message.upserted':
        kept.push(mutation);
        record(mutation.chatId, [mutation.message]);
        break;
      case 'messages.replaced':
        kept.push(mutation);
        record(mutation.chatId, mutation.messages);
        break;
      case 'pending_question.upserted': {
        kept.push(mutation);
        const before = current.tabsFile.pendingQuestions?.find(
          ({ requestId }) => requestId === mutation.question.requestId,
        );
        if (
          mutation.question.remoteAnswerTurnId !== undefined &&
          before?.remoteAnswerTurnId === undefined
        )
          setLatch(
            mutation.question.chatId,
            `answer:${mutation.question.requestId}`,
          );
        break;
      }
      case 'runtime.patched': {
        kept.push(mutation);
        const previous = current.runtimeByChatId[mutation.chatId];
        for (const row of mutation.runtime.queuedMessages ?? []) {
          const before = previous?.queuedMessages?.find(
            ({ id }) => id === row.id,
          );
          if (
            row.request.remoteInput === true &&
            before !== undefined &&
            before.request.remoteInput !== true
          )
            setLatch(mutation.chatId, row.id);
        }
        const bound = newlyBoundTurn(previous?.turn, mutation.runtime.turn);
        if (bound === undefined) break;
        const base = tab(mutation.chatId) ?? restoredHere(mutation.chatId);
        const stored = base !== undefined;
        const seen =
          written.get(mutation.chatId)?.get(bound.input) ??
          (stored ? loaded(mutation.chatId, bound.input) : 'unknown');
        const mayClear =
          bound.record.origin !== 'steer' &&
          !steeredRemotely(base, bound.input) &&
          !reexecutes(bound.record, bound.input, previous?.turn, base);
        pending.set(
          mutation.chatId,
          stored && (seen === 'unknown' || seen === undefined) && mayClear
            ? { turnId: bound.record.id, inputId: bound.input }
            : null,
        );
        const message = seen === 'unknown' ? undefined : seen;
        if (message?.remoteInput === true)
          setLatch(mutation.chatId, bound.input);
        else if (message !== undefined && mayClear && clearsLatch(message))
          latch.set(mutation.chatId, null);
        break;
      }
      case 'tab.removed':
      case 'tab.order_changed':
      case 'tab.active_changed':
      case 'message.removed':
      case 'pending_question.removed':
      case 'archive.removed':
      case 'archive.read_state_changed':
        kept.push(mutation);
        break;
      default: {
        const unclassified: never = mutation;
        return unclassified;
      }
    }
  }
  if (turnStart !== undefined) {
    const { chatId, turnId, inputId, keepsLatch } = turnStart;
    const base = tab(chatId);
    const seen =
      written.get(chatId)?.get(inputId) ??
      (base === undefined ? 'unknown' : loaded(chatId, inputId));
    const message = seen === 'unknown' ? undefined : seen;
    const record: TurnRecord = {
      id: turnId,
      origin: 'user',
      userMessageId: inputId,
      startedAtMs: 0,
      pauses: [],
    };
    if (message?.remoteInput === true || steeredRemotely(base, inputId))
      setLatch(chatId, inputId);
    else if (
      message !== undefined &&
      !keepsLatch &&
      typeof latch.get(chatId) !== 'string' &&
      !reexecutes(
        record,
        inputId,
        current.runtimeByChatId[chatId]?.turn,
        base,
      ) &&
      clearsLatch(message)
    ) {
      latch.set(chatId, null);
      pending.set(chatId, null);
    }
  }
  for (const live of mutations.length > 0 ||
  terminalPrompt !== undefined ||
  turnStart !== undefined
    ? current.tabsFile.tabs
    : []) {
    const stored = live.remoteTurnPendingBind;
    if (stored === undefined || pending.has(live.id)) continue;
    const seen =
      written.get(live.id)?.get(stored.inputId) ??
      loaded(live.id, stored.inputId);
    if (seen === 'unknown' || seen === undefined) continue;
    pending.set(live.id, null);
    if (clearsLatch(seen) && !steeredRemotely(live, stored.inputId))
      latch.set(live.id, null);
  }
  for (const mutation of kept) {
    const copy =
      mutation.type === 'archive.upserted'
        ? mutation.entry.tab
        : mutation.type === 'tab.created' &&
            (tab(mutation.tab.id) !== undefined ||
              restoredHere(mutation.tab.id) === mutation.tab)
          ? mutation.tab
          : undefined;
    const stored = copy?.remoteTurnPendingBind;
    if (copy === undefined || stored === undefined || pending.has(copy.id))
      continue;
    const inputs = messagesById(copy);
    const seen =
      written.get(copy.id)?.get(stored.inputId) ??
      (inputs === 'unknown' ? undefined : inputs.get(stored.inputId));
    if (seen === undefined) continue;
    pending.set(copy.id, null);
    if (clearsLatch(seen) && !steeredRemotely(copy, stored.inputId))
      latch.set(copy.id, null);
  }
  if (terminalPrompt?.remote === true)
    setLatch(terminalPrompt.chatId, `terminal:${terminalPrompt.promptId}`);
  else if (terminalPrompt?.startsTurn === true) {
    pending.set(terminalPrompt.chatId, null);
    if (typeof latch.get(terminalPrompt.chatId) !== 'string')
      latch.set(terminalPrompt.chatId, null);
  }
  if (
    refusedAnswer?.keepsLatch === false &&
    !latch.has(refusedAnswer.chatId) &&
    tab(refusedAnswer.chatId)?.remoteTurnLatch ===
      `answer:${refusedAnswer.requestId}`
  ) {
    const { chatId, before } = refusedAnswer;
    latch.set(chatId, before.remoteTurnLatch ?? null);
    pending.set(chatId, before.remoteTurnPendingBind ?? null);
  }
  const finalTab = (chatId: string): PersistedChatTab | undefined => {
    let found = tab(chatId);
    for (const mutation of kept)
      if (mutation.type === 'tab.created' && mutation.tab.id === chatId)
        found = mutation.tab;
    return found;
  };
  const removedHere = (chatId: string): boolean =>
    kept.some(
      (mutation) =>
        mutation.type === 'tab.removed' && mutation.tabId === chatId,
    );
  const samePending = (
    value: PendingBind | null,
    stored: PendingBind | undefined,
  ): boolean =>
    value === null
      ? stored === undefined
      : stored?.turnId === value.turnId && stored.inputId === value.inputId;
  for (const [index, mutation] of kept.entries()) {
    if (mutation.type !== 'archive.upserted') continue;
    const copy = mutation.entry.tab;
    const value = latch.get(copy.id);
    const bind = pending.get(copy.id);
    if (
      (value === undefined || (copy.remoteTurnLatch ?? null) === value) &&
      (bind === undefined || samePending(bind, copy.remoteTurnPendingBind))
    )
      continue;
    try {
      const {
        remoteTurnLatch: latched,
        remoteTurnPendingBind: carried,
        ...rest
      } = copy;
      const nextLatch = value === undefined ? latched : (value ?? undefined);
      const nextBind = bind === undefined ? carried : (bind ?? undefined);
      kept[index] = {
        ...mutation,
        entry: {
          ...mutation.entry,
          tab: {
            ...rest,
            ...(nextLatch === undefined ? {} : { remoteTurnLatch: nextLatch }),
            ...(nextBind === undefined
              ? {}
              : { remoteTurnPendingBind: nextBind }),
          },
        },
      };
    } catch {}
  }
  for (const [chatId, value] of Array.from(latch)) {
    const target = finalTab(chatId);
    if (target === undefined || removedHere(chatId)) continue;
    if (
      value === null &&
      tab(chatId) === undefined &&
      restoredHere(chatId) === undefined
    )
      continue;
    if ((target.remoteTurnLatch ?? null) === value) continue;
    kept.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { remoteTurnLatch: value },
    });
  }
  for (const [chatId, value] of Array.from(pending)) {
    const target = finalTab(chatId);
    if (target === undefined || removedHere(chatId)) continue;
    if (tab(chatId) === undefined && restoredHere(chatId) === undefined)
      continue;
    if (samePending(value, target.remoteTurnPendingBind)) continue;
    kept.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { remoteTurnPendingBind: value },
    });
  }
  return kept;
}
