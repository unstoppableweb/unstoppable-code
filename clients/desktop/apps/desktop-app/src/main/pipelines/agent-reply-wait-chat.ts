/**
 * The `wait-for-agent-reply` wait deps over canonical chat state: where a
 * `message_id` stands (host queue, input-delivery ledger, transcript), the
 * chat's running or latest turn, the chat-state owner's settlement
 * (`ChatStateService.settledTurn`) and scope-filtered commit wake-ups.
 * Reads IDs and states only, never message text.
 */
import { isInputLedger } from '@canopy/desktop-shared/chat-input-delivery';
import type { ActiveChatInputProvider } from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import type { ChatStateSnapshot } from '@canopy/desktop-shared/types';
import type { ChatReadContext } from '../project-discovery/chat-target';
import type { ChatStateService } from '../services/chat-state-service';
import type {
  AgentReplyWaitDeps,
  CurrentTurn,
  TurnSettlement,
  WatchedInput,
} from './agent-reply-wait';

/** Where a `message_id` stands in a chat's state, before any transcript fallback. */
export function locateInputInChat(
  snapshot: ChatStateSnapshot,
  chatId: string,
  messageId: string,
):
  | WatchedInput
  | { kind: 'queued'; userMessageId: string }
  | { kind: 'cancelled_row' }
  | { kind: 'not_in_ledger' } {
  // A queue row ID resolves only while its entry is still queued.
  const queued = snapshot.runtimeByChatId[chatId]?.queuedMessages?.find(
    (entry) =>
      entry.id === messageId || entry.request.userMessageId === messageId,
  );
  if (queued)
    return { kind: 'queued', userMessageId: queued.request.userMessageId };
  const tab = snapshot.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId,
  );
  const ledger =
    tab && isInputLedger(tab.inputDelivery) ? tab.inputDelivery : undefined;
  const row = ledger?.rows.find((candidate) => candidate.id === messageId);
  if (!row) return { kind: 'not_in_ledger' };
  // The latest picked-up attempt names the turn it ran in; a steer names the
  // root turn it joined.
  const pickedUp = [...row.attempts]
    .reverse()
    .find(
      (attempt) =>
        attempt.pickedUpAt !== undefined &&
        attempt.rootUserMessageId !== undefined,
    );
  if (pickedUp?.rootUserMessageId !== undefined)
    return { kind: 'turn', turnId: pickedUp.rootUserMessageId };
  // The accepted prompt picks up an agent-sent row with no delivery attempt
  // (a Codex chat): the row's own message opened the turn.
  if (row.state === 'picked-up') return { kind: 'turn', turnId: row.id };
  return row.state === 'cancelled'
    ? { kind: 'cancelled_row' }
    : { kind: 'pending' };
}

/**
 * CAN-5727: whether the chat's turn `endedTurnId` was refused because its AI
 * Credits ran out. The chat keeps one refusal mark, for its latest refused
 * turn, and no turn may run since. When `endedTurnId` is the chat's last
 * ended turn, the mark counts if it was set while that turn ran. A turn
 * refused before it started (a Codex chat refused while it set up) has no
 * such record; its own failed end ties the mark to it instead: set by then,
 * and after the chat's last ended turn ended, so an earlier turn's mark
 * never counts.
 */
function turnCreditRefused(
  snapshot: ChatStateSnapshot,
  chatId: string,
  endedTurnId: string,
  failedAt: number | undefined,
): boolean {
  const refusal = snapshot.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId,
  )?.aiCreditsNoBillingSource;
  const turn = snapshot.runtimeByChatId[chatId]?.turn;
  // Only main's own billing verdict counts, never matching error text.
  if (refusal === undefined || refusal.stamped !== true) return false;
  const ended = turn?.lastEnded;
  // A mark that names its refused turn's input decides by that alone, even
  // with a later turn already running.
  if (refusal.userMessageId !== undefined)
    return (
      refusal.userMessageId === endedTurnId ||
      (ended !== undefined &&
        ended.id === endedTurnId &&
        ended.userMessageId === refusal.userMessageId)
    );
  // An older mark decides by time, which no turn may have run since.
  if (turn?.current !== undefined) return false;
  if (
    ended !== undefined &&
    (ended.id === endedTurnId || ended.userMessageId === endedTurnId)
  )
    // Set while it ran: a later input refused before it started leaves this
    // turn the last ended one but sets the mark after this turn ended.
    return (
      refusal.detectedAt >= ended.startedAtMs &&
      refusal.detectedAt <= (ended.endedAtMs ?? failedAt ?? Infinity)
    );
  return (
    failedAt !== undefined &&
    refusal.detectedAt <= failedAt &&
    (ended?.endedAtMs === undefined || refusal.detectedAt > ended.endedAtMs)
  );
}

export interface ChatReplyWaitServices {
  chatState: Pick<
    ChatStateService,
    'settledTurn' | 'subscribe' | 'hasTranscriptMessage'
  >;
  readSnapshot(): Promise<ChatStateSnapshot>;
  activeInput(): ReturnType<ActiveChatInputProvider['getActiveChatInput']>;
  /** The newest turn the transcript holds complete, or null. */
  latestSettledTurnId(): Promise<string | null>;
}

export function createChatReplyWaitDeps(
  context: ChatReadContext,
  services: ChatReplyWaitServices,
): AgentReplyWaitDeps {
  const scope = {
    projectId: context.scope.workspaceId,
    worktreeId: context.scope.worktreeId,
  };
  const chatId = context.scope.chatId;
  // The idle-path turn, for the legacy-chat guard in `settle`.
  let latestTurnId: string | null = null;
  // A queue row ID seen while queued, followed by its user message after
  // dispatch removes the row.
  let queuedUserMessageId: string | undefined;
  let unknownOnce = false;
  // CAN-5727: every input the chat's refusal mark named while this wait
  // watched, with when it was refused, so a later turn that replaces the mark
  // (refused in turn) or starts before the wait classifies its turn can't
  // hide the refusal. An attempt of the same input that started later ends
  // it: that retry's own end decides.
  interface Refusal {
    detectedAt: number;
    signInProvider?: 'claude' | 'codex';
    /** The wallet the refusing session billed, as recorded with it. */
    billingOwner?: string;
  }
  const refusedInputs = new Map<string, Refusal>();
  const refuse = (
    userMessageId: string,
    detectedAt: number,
    signInProvider: 'claude' | 'codex' | undefined,
    billingOwner: string | undefined,
  ): void => {
    const known = refusedInputs.get(userMessageId);
    if (known !== undefined && known.detectedAt >= detectedAt) return;
    refusedInputs.set(userMessageId, {
      detectedAt,
      ...(signInProvider === undefined ? {} : { signInProvider }),
      ...(billingOwner === undefined ? {} : { billingOwner }),
    });
  };
  const readSnapshot = async (): Promise<ChatStateSnapshot> => {
    const snapshot = await services.readSnapshot();
    const tab = snapshot.tabsFile.tabs.find(
      (candidate) => candidate.id === chatId,
    );
    const mark = tab?.aiCreditsNoBillingSource;
    // Only main's own billing verdict counts, never matching error text.
    if (mark?.userMessageId !== undefined && mark.stamped === true)
      refuse(
        mark.userMessageId,
        mark.detectedAt,
        mark.signInResolves === true ? mark.provider : undefined,
        mark.billingOwner,
      );
    // The chat's own record of refused inputs, which only a later attempt of
    // the same input clears: a refusal from before this wait watched counts.
    for (const entry of tab?.aiCreditsRefusedInputs ?? [])
      refuse(
        entry.userMessageId,
        entry.detectedAt,
        entry.signInResolves === true ? entry.provider : undefined,
        entry.billingOwner,
      );
    const turn = snapshot.runtimeByChatId[chatId]?.turn;
    for (const attempt of [turn?.current, turn?.lastEnded]) {
      const refused =
        attempt?.userMessageId === undefined
          ? undefined
          : refusedInputs.get(attempt.userMessageId);
      if (
        attempt?.userMessageId !== undefined &&
        refused !== undefined &&
        attempt.startedAtMs > refused.detectedAt
      )
        refusedInputs.delete(attempt.userMessageId);
    }
    return snapshot;
  };
  /** The refusal of `turnId`'s latest attempt, if it was refused. */
  const refusalOf = (
    endedTurnId: string,
    settledUserMessageId: string | null,
  ): Refusal | undefined =>
    refusedInputs.get(endedTurnId) ??
    (settledUserMessageId === null
      ? undefined
      : refusedInputs.get(settledUserMessageId));
  let latching: Promise<unknown> | null = null;
  const latch = (): void => {
    latching ??= readSnapshot()
      .catch(() => undefined)
      .finally(() => {
        latching = null;
      });
  };
  return {
    async locateInput(input): Promise<WatchedInput> {
      const messageId = queuedUserMessageId ?? input;
      const snapshot = await readSnapshot();
      const located = locateInputInChat(snapshot, chatId, messageId);
      if (located.kind === 'queued') {
        queuedUserMessageId = located.userMessageId;
        // CAN-5727: the queue puts a prompt the provider accepted and then
        // refused for AI Credits back in place under its own message, where it
        // waits for the person. It counts only when this prompt's own turn
        // ended failed and that turn is the one the chat's mark refused.
        const settled = await services.chatState.settledTurn({
          ...scope,
          chatId,
          userMessageId: located.userMessageId,
        });
        const turnId = settled.userMessageId ?? located.userMessageId;
        // A queued input refused as the queue drained never ran a turn: the
        // chat's record of it decides, until an attempt of it starts.
        if (refusedInputs.has(located.userMessageId))
          return { kind: 'credit_refused', turnId: located.userMessageId };
        return settled.outcome === 'failed' &&
          turnCreditRefused(snapshot, chatId, turnId, settled.endedAt)
          ? { kind: 'credit_refused', turnId }
          : { kind: 'pending' };
      }
      if (located.kind !== 'cancelled_row' && located.kind !== 'not_in_ledger')
        return located;
      // An ordinary fallback dispatch, or a chat from before the ledger.
      if (
        await services.chatState.hasTranscriptMessage(scope, chatId, messageId)
      )
        return { kind: 'turn', turnId: messageId };
      if (located.kind === 'cancelled_row') return { kind: 'never_ran' };
      // Dispatch removes the queue row before the ledger or transcript holds
      // the message: a message seen queued keeps waiting, and any other ID is
      // re-checked once on the next pass before it's unknown.
      if (queuedUserMessageId !== undefined || !unknownOnce) {
        unknownOnce = true;
        return { kind: 'pending' };
      }
      return { kind: 'unknown' };
    },
    async currentTurn(): Promise<CurrentTurn> {
      const active = await services.activeInput();
      switch (active.state) {
        case 'active':
          return active.inputId !== undefined
            ? { kind: 'turn', turnId: active.inputId }
            : { kind: 'unknown' };
        case 'pending':
          return { kind: 'pending' };
        case 'unknown':
          return { kind: 'unknown' };
        case 'idle':
          latestTurnId = await services.latestSettledTurnId();
          return latestTurnId === null
            ? { kind: 'none' }
            : { kind: 'turn', turnId: latestTurnId };
      }
    },
    async settle(turnId): Promise<TurnSettlement> {
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: turnId,
      });
      if (
        settled.outcome === 'pending' &&
        turnId === latestTurnId &&
        (await services.activeInput()).state === 'idle'
      ) {
        // A transcript-complete turn the chat-state owner never marked
        // accepted (a chat from before acceptance markers): idle means it ended.
        return { outcome: 'completed', endedTurnId: turnId, abandoned: false };
      }
      return {
        outcome: settled.outcome,
        endedTurnId: settled.userMessageId ?? turnId,
        abandoned: settled.abandoned,
      };
    },
    async creditRefused(endedTurnId): Promise<boolean> {
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: endedTurnId,
      });
      await latching;
      const snapshot = await readSnapshot();
      // Its own input's refusal, seen while the wait watched.
      if (
        settled.outcome === 'failed' &&
        refusalOf(endedTurnId, settled.userMessageId) !== undefined
      )
        return true;
      return turnCreditRefused(
        snapshot,
        chatId,
        endedTurnId,
        settled.outcome === 'failed' ? settled.endedAt : undefined,
      );
    },
    async refusalSignInProvider(endedTurnId) {
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: endedTurnId,
      });
      await latching;
      await readSnapshot();
      return refusalOf(endedTurnId, settled.userMessageId)?.signInProvider;
    },
    async refusalBillingOwner(endedTurnId) {
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: endedTurnId,
      });
      await latching;
      await readSnapshot();
      return refusalOf(endedTurnId, settled.userMessageId)?.billingOwner;
    },
    onChange(listener): () => void {
      // Events carry no chat ID; sibling chats in the worktree also wake the
      // wait, which coalescing bounds.
      return services.chatState.subscribe((event) => {
        if (
          event.projectId === scope.projectId &&
          event.worktreeId === scope.worktreeId
        ) {
          // A refusal mark is seen as it lands, before a later turn can
          // replace it.
          latch();
          listener();
        }
      });
    },
  };
}

/**
 * Production services. Imports are deferred to the first wait so main's
 * startup graph never loads chat state through the pipeline host.
 */
export async function desktopChatReplyWaitServices(
  context: ChatReadContext,
): Promise<ChatReplyWaitServices> {
  const [{ getActiveChatInputProvider }, { TranscriptReader }] =
    await Promise.all([
      import('../services/active-chat-input'),
      import('../project-discovery/reads/transcript'),
    ]);
  // Destructured on its own so the chat boundary check can cap its references.
  const { getChatStateService, readChatWatcherSnapshot } =
    await import('../services/chat-state-service');
  const scope = {
    projectId: context.scope.workspaceId,
    worktreeId: context.scope.worktreeId,
  };
  return {
    chatState: getChatStateService(),
    readSnapshot: () => readChatWatcherSnapshot(scope),
    activeInput: () =>
      getActiveChatInputProvider().getActiveChatInput(context.address),
    async latestSettledTurnId(): Promise<string | null> {
      const page = await new TranscriptReader(context).readPage({
        view: 'turns',
      });
      const newest = [...(page.turns ?? [])]
        .filter((turn) => turn.complete)
        .sort(
          (left, right) => right.start - left.start || right.end - left.end,
        )[0];
      return newest?.id ?? null;
    },
  };
}
