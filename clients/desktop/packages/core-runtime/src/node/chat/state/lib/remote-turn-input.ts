import { stripPendingBind } from './remote-turn-pending-bind';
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

/**
 * Inputs that carry on a turn someone else started rather than start one of
 * their own: a resume after a restart, the host's restart to load tools, and
 * a watcher's or hook's delivery (CAN-8335).
 */
const CONTINUATION_SOURCES: ReadonlySet<UserMessageSource> = new Set([
  'auto_resume',
  'deferred_tools_reload',
  'immediate_turn_restart',
  'watcher',
  'hook',
]);

/**
 * A person's or another agent's input that starts a turn of its own: shown,
 * sent, never a delegate's row, and not a continuation. Some producers save
 * a watcher's delivery or a resume without its source, so their markers
 * count too.
 */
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

/**
 * The stamp another computer's answer to a blocking question carries: the
 * turn waiting on it, or its active input before the turn's id is known.
 */
export function remoteAnswerTurn(
  runtime: ChatRuntimeState | undefined,
): Pick<PersistedPendingQuestion, 'remoteAnswerTurnId'> {
  const id = runtime?.turn?.current?.id ?? runtime?.activeTurn?.userMessageId;
  return { remoteAnswerTurnId: id ?? 'unknown-turn' };
}

type TurnRecord = NonNullable<TurnState['current']>;

/**
 * Whether a message started its turn rather than joined one: an ordinary
 * prompt carries no steering block, and a delivered input that starts a
 * turn says so in a readable one. A steer, or a steering block that can't
 * be read, never did.
 */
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

/**
 * The turn whose first input this commit binds: a turn that starts with its
 * input, or one that started unbound (a native Claude turn) and binds it now.
 * The latest such turn, or `undefined` when no first input binds.
 */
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

/**
 * A turn that runs an earlier turn's input again: the host's restart to
 * load tools, a restart, or a prompt that already began another turn.
 */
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

/**
 * How each chat-state mutation kind bears on the remote-turn latch
 * (CAN-8335): a kind that can write a user message, a question, a queued
 * request or the latch itself `derives` it in `withRemoteTurnLatch`; the
 * rest write no input. A new kind must be classified here, and the census
 * golden drives every deriving kind through the one function.
 */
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

/**
 * The terminal session's decision for a prompt its Claude terminal just
 * submitted, from the session's own state: who wrote the prompt's input and
 * whether the prompt started a turn. Never read from a request or payload.
 */
export interface TerminalPromptLatch {
  chatId: string;
  promptId: string;
  remote: boolean;
  startsTurn: boolean;
}

type PendingBind = NonNullable<PersistedChatTab['remoteTurnPendingBind']>;

/**
 * The bind's checks on the input itself: an unmarked input of the chat's own
 * that started its turn clears the latch.
 */
function clearsLatch(message: PersistedChatMessage): boolean {
  return (
    message.remoteInput !== true &&
    isOwnInput(message) &&
    startedItsTurn(message)
  );
}

/** A tab's messages, or `unknown` when its transcript wasn't loaded. */
function messagesOf(
  tab: PersistedChatTab | undefined,
): readonly PersistedChatMessage[] | 'unknown' {
  try {
    return tab?.messages ?? [];
  } catch {
    return 'unknown';
  }
}

/**
 * A tab's messages by id, in one pass like the commit's own index (never a
 * search per message), or `unknown` when its transcript wasn't loaded.
 */
function messagesById(
  tab: PersistedChatTab | undefined,
): ReadonlyMap<string, PersistedChatMessage> | 'unknown' {
  const messages = messagesOf(tab);
  if (messages === 'unknown') return 'unknown';
  const byId = new Map<string, PersistedChatMessage>();
  for (const message of messages) byId.set(message.id, message);
  return byId;
}

/**
 * The first user message a written copy of a tab marks that its prior copy
 * didn't. An unknown prior copy counts every mark: setting never fails open.
 * When that prior copy has a pending bind whose input the written copy
 * holds, only a mark after that input is new (CAN-8538).
 */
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

/**
 * The chat's remote-turn latch updates a commit's own writes imply
 * (CAN-8335). The repository applies them to every commit, in the same
 * transaction as the writes, and nothing else clears the latch:
 *
 * - a committed user message marked `remoteInput` (live or archived), a
 *   question another computer answered, or a queued row another computer
 *   edited sets it, except a refused prompt the queue keeps unsent
 *   (`unsentRemoteInputId`, CAN-8775);
 * - the commit that binds a turn's first input (as the turn starts, or
 *   later for a turn that started unbound) clears it only when that input
 *   is an unmarked input of the chat's own that started this turn (an
 *   ordinary prompt, or a delivered input whose readable steering block says
 *   it starts a turn; never a steer or an unreadable block), is not a
 *   continuation, a hidden row or a resume, and begins no earlier
 *   turn's work again (a restart, a reload to load tools, a reused prompt);
 *   an autonomous turn, or a first input this commit can't see, leaves it;
 * - a Claude terminal turn binds no input, so the terminal session's own
 *   decision for a prompt it just submitted (`terminalPrompt`, a main-only
 *   commit option) sets it for another computer's prompt and clears it only
 *   for this computer's prompt that started its turn.
 *
 * A writer's own patch, created tab or archived copy may set the latch but
 * never clear it.
 */
export function withRemoteTurnLatch(
  current: CanonicalChatState,
  mutations: readonly ChatCoreMutation[],
  terminalPrompt?: TerminalPromptLatch,
  /** A refused remote prompt the queue keeps unsent (CAN-8775). */
  unsentRemoteInputId?: string,
): ChatCoreMutation[] {
  const latch = new Map<string, string | null>();
  // A newly set latch drops a pending bind: a deferred clear never lands
  // after newer remote work (CAN-8423).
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
  // A transcript this commit didn't load throws when read; its message is
  // then unknown, never absent. Each chat, and each copy a commit restores
  // one as, is indexed once per commit.
  const indexes = new Map<
    string | PersistedChatTab,
    ReadonlyMap<string, PersistedChatMessage> | 'unknown'
  >();
  const loaded = (
    chatId: string,
    messageId: string,
  ): PersistedChatMessage | undefined | 'unknown' => {
    // A chat this commit restores reads the restored copy (CAN-8538).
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
      // An unknown prior row sets it too: setting never fails open.
      const before = loaded(chatId, message.id);
      if (before === 'unknown' || before?.remoteInput !== true)
        setLatch(chatId, message.id);
    }
  };
  /**
   * A written copy of the same chat (a same-id rewrite, an archive or a
   * restore) keeps the chat's latch and takes a new mark's.
   */
  const latchedCopy = (
    next: PersistedChatTab,
    prior: PersistedChatTab | undefined,
  ): PersistedChatTab => {
    const mark = newlyMarked(next, prior);
    const value = next.remoteTurnLatch ?? prior?.remoteTurnLatch ?? mark;
    // The chat's own copy keeps the bind of the copy it replaces, never the
    // writer's. A write that brings a new mark or changes the latch sets it
    // through `setLatch`, which drops the bind; the commit's final latch and
    // bind land on the copy at the end (CAN-8423, CAN-8538).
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
      // A copy whose transcript wasn't loaded can't be written either; the
      // reducer refuses it, and the commit with it.
      return next;
    }
  };
  /**
   * A fork, or a restore under a new id, copies another chat's transcript: it
   * takes that chat's current latch, set or unset, and only marks its source
   * doesn't carry. A source it can't read leaves the copy latched.
   */
  const sourcedCopy = (
    next: PersistedChatTab,
    sourceId: string,
  ): PersistedChatTab => {
    const source = tab(sourceId) ?? archivedTab(sourceId);
    const value =
      source === undefined || messagesOf(source) === 'unknown'
        ? (next.remoteTurnLatch ?? `copy:${sourceId}`)
        : (source.remoteTurnLatch ?? newlyMarked(next, source));
    if (
      value === next.remoteTurnLatch &&
      next.remoteTurnPendingBind === undefined
    )
      return next;
    try {
      const { remoteTurnLatch: _copied, ...rest } = stripPendingBind(next);
      void _copied;
      return value === undefined ? rest : { ...rest, remoteTurnLatch: value };
    } catch {
      return next;
    }
  };
  const kept: ChatCoreMutation[] = [];
  /** The copy this commit has restored an archived chat as so far. */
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
        // A writer may set the latch but never touches a pending bind.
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
        // A chat this commit restores is checked against the restored copy,
        // which holds its earlier inputs (CAN-8538).
        const base = tab(mutation.chatId) ?? restoredHere(mutation.chatId);
        const stored = base !== undefined;
        const seen =
          written.get(mutation.chatId)?.get(bound.input) ??
          (stored ? loaded(mutation.chatId, bound.input) : 'unknown');
        // The checks that need no message: a steer or a turn that runs
        // earlier work again never clears.
        const mayClear =
          bound.record.origin !== 'steer' &&
          !reexecutes(bound.record, bound.input, previous?.turn, base);
        // A newer bind replaces a pending one. An input this commit can't
        // read, or a loaded window doesn't hold, leaves the latch, and is
        // evaluated when a later commit finds it. A chat that isn't stored
        // at the commit's start can't have its earlier inputs checked, so
        // its bind records nothing and the latch stays (CAN-8423).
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
  // A pending bind is decided at the first commit that finds its input. A
  // commit that writes nothing stays empty, and an input a loaded window
  // doesn't hold decides nothing yet.
  for (const live of mutations.length > 0 || terminalPrompt !== undefined
    ? current.tabsFile.tabs
    : []) {
    const stored = live.remoteTurnPendingBind;
    if (stored === undefined || pending.has(live.id)) continue;
    const seen =
      written.get(live.id)?.get(stored.inputId) ??
      loaded(live.id, stored.inputId);
    if (seen === 'unknown' || seen === undefined) continue;
    pending.set(live.id, null);
    if (clearsLatch(seen)) latch.set(live.id, null);
  }
  // The chat's own copies this commit writes carry its bind too: an archived
  // copy, a same-id rewrite or a restored tab that holds the input decides
  // it (CAN-8534, CAN-8538).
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
    if (clearsLatch(seen)) latch.set(copy.id, null);
  }
  if (terminalPrompt?.remote === true)
    setLatch(terminalPrompt.chatId, `terminal:${terminalPrompt.promptId}`);
  else if (terminalPrompt?.startsTurn === true) {
    // A newer turn replaces a pending bind.
    pending.set(terminalPrompt.chatId, null);
    if (typeof latch.get(terminalPrompt.chatId) !== 'string')
      latch.set(terminalPrompt.chatId, null);
  }
  // The tab each chat ends the commit as: a tab this commit creates, else
  // the stored one. A same-id rewrite of a stored tab is that tab, so the
  // commit's latch and bind land on it; a new tab only takes a set latch,
  // and a removed one takes nothing (CAN-8423).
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
  // An archived copy takes the commit's final latch and bind in place, as
  // the stored tab does (CAN-8538).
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
    } catch {
      // A copy whose transcript wasn't loaded is refused by the reducer, as
      // in `latchedCopy`.
    }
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
  // A pending bind is written to a tab stored at the commit's start, or the
  // chat this commit restores, that this commit doesn't remove.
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
