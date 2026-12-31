import type { AgentProviderType } from '@canopy/agent-transcript';

import { isRecord } from '../../type-guards';

import type {
  ChatRetryActivityListener,
  ChatRetryNonRetryableFailure,
  ChatRetrySchedulerPolicy,
  ChatRetrySchedulerPorts,
  ChatRetrySnapshotEntry,
  ChatRetryState,
  ChatRetryTarget,
  ChatRetryTimerCancel,
  ChatTransientRetryScheduler,
} from './ports';

type RetryPhase =
  | 'scheduled'
  | 'dispatching'
  | 'awaiting_outcome'
  | 'exhausted';

interface RetryEntry<Prompt> {
  target: ChatRetryTarget;
  provider: AgentProviderType;
  phase: RetryPhase;
  attempt: number;
  nextRetryAt: number | null;
  timer: ChatRetryTimerCancel | null;
  pinnedPrompt: Prompt | null;
  originUserMessageId: string | null;
  pendingRetryUserMessageId: string | null;
  sendAccepted: boolean;
  recentFailureEvents: unknown[];
  sawAgentActivity: boolean;
}

interface RecentAttemptEvents {
  events: unknown[];
  sawAgentActivity: boolean;
}

interface PendingRetryStart {
  originUserMessageId: string | null;
  target: ChatRetryTarget;
  provider: AgentProviderType;
  generation: number;
}

const MAX_RECENT_FAILURE_EVENTS = 30;

export class ChatRetryHeldError extends Error {
  constructor() {
    super('The automatic retry waits for background work to end.');
    this.name = 'ChatRetryHeldError';
  }
}

function chatKey(target: ChatRetryTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

function appendRecentEvent(events: unknown[], eventData: unknown): void {
  events.push(eventData);
  if (events.length > MAX_RECENT_FAILURE_EVENTS) {
    events.splice(0, events.length - MAX_RECENT_FAILURE_EVENTS);
  }
}

export function createChatTransientRetryScheduler<Prompt>(
  ports: ChatRetrySchedulerPorts<Prompt>,
  policy: ChatRetrySchedulerPolicy<Prompt>,
): ChatTransientRetryScheduler {
  const retryEntries = new Map<string, RetryEntry<Prompt>>();
  const pendingRetryStarts = new Map<string, PendingRetryStart>();
  const recentEventsByKey = new Map<string, RecentAttemptEvents>();
  const generationByKey = new Map<string, number>();
  const ignoredRetryUserMessageIds = new Set<string>();
  const retryActivityListeners = new Set<ChatRetryActivityListener>();
  let disposed = false;

  function notifyRetryActivity(
    target: ChatRetryTarget,
    active: boolean,
    retryUserMessageId?: string,
  ): void {
    for (const listener of Array.from(retryActivityListeners))
      listener(target, active, retryUserMessageId);
  }

  function bumpGeneration(key: string): number {
    const generation = (generationByKey.get(key) ?? 0) + 1;
    generationByKey.set(key, generation);
    return generation;
  }

  function ignoreRetryUserMessageId(userMessageId: string): void {
    ignoredRetryUserMessageIds.add(userMessageId);
  }

  function isTransientFailure(
    target: ChatRetryTarget,
    provider: AgentProviderType,
    events: readonly unknown[],
  ): boolean {
    return ports.failurePolicy.isTransient(target, provider, events);
  }

  function nonRetryableFailureAttention(
    target: ChatRetryTarget,
    provider: AgentProviderType,
    events: readonly unknown[],
  ): ChatRetryNonRetryableFailure | null {
    return ports.failurePolicy.attention(target, provider, events);
  }

  function retryStateData(
    entry: RetryEntry<Prompt>,
    active: boolean,
  ): ChatRetryState {
    return {
      provider: entry.provider,
      active,
      attempt: entry.attempt,
      maxAttempts: policy.maxAttempts,
      nextRetryAt: active ? entry.nextRetryAt : null,
      exhausted: active && entry.phase === 'exhausted',
    };
  }

  function emitEntryState(entry: RetryEntry<Prompt>, active: boolean): void {
    notifyRetryActivity(
      entry.target,
      active && entry.phase !== 'exhausted',
      entry.pendingRetryUserMessageId ?? undefined,
    );
    ports.state.emit(entry.target, retryStateData(entry, active));
  }

  function deleteEntryWithoutGenerationBump(
    key: string,
    entry: RetryEntry<Prompt>,
    emitInactive: boolean,
  ): void {
    entry.timer?.();
    retryEntries.delete(key);
    pendingRetryStarts.delete(key);
    recentEventsByKey.delete(key);
    if (emitInactive) emitEntryState(entry, false);
  }

  function clearLiveEntry(key: string, entry: RetryEntry<Prompt>): void {
    bumpGeneration(key);
    if (entry.pendingRetryUserMessageId) {
      ignoreRetryUserMessageId(entry.pendingRetryUserMessageId);
    }
    deleteEntryWithoutGenerationBump(key, entry, true);
  }

  function isLiveEntry(
    key: string,
    generation: number,
    entry: RetryEntry<Prompt>,
  ): boolean {
    return (
      !disposed &&
      generationByKey.get(key) === generation &&
      retryEntries.get(key) === entry
    );
  }

  function armRetryTimer(
    key: string,
    entry: RetryEntry<Prompt>,
    generation: number,
  ): void {
    const delay = policy.delaysMs[entry.attempt - 1];
    if (delay === undefined) return;
    entry.timer?.();
    entry.phase = 'scheduled';
    entry.nextRetryAt = ports.clock.now() + delay;
    entry.timer = ports.clock.setTimer(() => {
      void dispatchScheduledRetry(key, generation);
    }, delay);
    emitEntryState(entry, true);
  }

  async function dispatchScheduledRetry(
    key: string,
    generation: number,
  ): Promise<void> {
    const entry = retryEntries.get(key);
    if (
      !entry ||
      entry.phase !== 'scheduled' ||
      !isLiveEntry(key, generation, entry)
    ) {
      return;
    }

    entry.timer = null;
    entry.phase = 'dispatching';
    try {
      const autoRetry = await ports.preferences.autoRetryTransientErrors();
      if (!isLiveEntry(key, generation, entry)) return;
      if (!autoRetry) {
        clearLiveEntry(key, entry);
        return;
      }

      if (ports.hostFacts.isBusy(entry.target)) {
        clearLiveEntry(key, entry);
        return;
      }

      const input = await ports.chatReads.latestInput(entry.target);
      if (!isLiveEntry(key, generation, entry)) return;
      if (!input || !input.visible) {
        clearLiveEntry(key, entry);
        return;
      }
      entry.provider = input.provider(entry.provider);
      if (entry.provider === 'claude' && input.terminalBacked) {
        clearLiveEntry(key, entry);
        return;
      }

      entry.pinnedPrompt = input.mustContinue
        ? policy.continuePrompt
        : (entry.pinnedPrompt ?? input.resumePrompt());
      if (!isLiveEntry(key, generation, entry)) return;

      const userMessageId = ports.newUserMessageId();
      entry.pendingRetryUserMessageId = userMessageId;
      entry.sendAccepted = false;
      entry.recentFailureEvents = [];
      entry.sawAgentActivity = false;
      entry.nextRetryAt = null;
      entry.phase = 'awaiting_outcome';
      notifyRetryActivity(entry.target, true, userMessageId);

      try {
        await ports.send.send(
          entry.target,
          entry.pinnedPrompt,
          userMessageId,
          () => isLiveEntry(key, generation, entry),
        );
        if (isLiveEntry(key, generation, entry)) entry.sendAccepted = true;
      } catch (error) {
        const liveEntry = retryEntries.get(key);
        if (
          liveEntry &&
          generationByKey.get(key) === generation &&
          liveEntry.phase === 'awaiting_outcome' &&
          liveEntry.pendingRetryUserMessageId === userMessageId
        ) {
          if (error instanceof ChatRetryHeldError) {
            liveEntry.pendingRetryUserMessageId = null;
            armRetryTimer(key, liveEntry, bumpGeneration(key));
          } else clearLiveEntry(key, liveEntry);
        }
      }
    } catch {
      const liveEntry = retryEntries.get(key);
      if (liveEntry && isLiveEntry(key, generation, liveEntry)) {
        clearLiveEntry(key, liveEntry);
      }
    }
  }

  function beginRetryCycle(
    target: ChatRetryTarget,
    provider: AgentProviderType,
    events: readonly unknown[],
    sawAgentActivity: boolean,
    originUserMessageId: string | null,
  ): void {
    if (!isTransientFailure(target, provider, events)) return;

    const key = chatKey(target);
    const generation = bumpGeneration(key);
    pendingRetryStarts.set(key, {
      target,
      provider,
      generation,
      originUserMessageId,
    });
    notifyRetryActivity(target, true);
    void (async (): Promise<void> => {
      try {
        const autoRetry = await ports.preferences.autoRetryTransientErrors();
        const pending = pendingRetryStarts.get(key);
        if (
          generationByKey.get(key) !== generation ||
          pending?.generation !== generation
        ) {
          return;
        }
        pendingRetryStarts.delete(key);
        if (!autoRetry) {
          notifyRetryActivity(target, false);
          return;
        }

        const entry: RetryEntry<Prompt> = {
          target,
          provider,
          phase: 'scheduled',
          attempt: 1,
          nextRetryAt: null,
          timer: null,
          pinnedPrompt: sawAgentActivity ? policy.continuePrompt : null,
          originUserMessageId,
          pendingRetryUserMessageId: null,
          sendAccepted: false,
          recentFailureEvents: [],
          sawAgentActivity: false,
        };
        retryEntries.set(key, entry);
        armRetryTimer(key, entry, generation);
      } catch {
        if (generationByKey.get(key) === generation) {
          pendingRetryStarts.delete(key);
          notifyRetryActivity(target, false);
        }
      }
    })();
  }

  function handleAwaitingOutcome(
    key: string,
    entry: RetryEntry<Prompt>,
    eventData: unknown,
  ): ChatRetryNonRetryableFailure | null {
    if (!isRecord(eventData)) return null;
    const eventUserMessageId = ports.failurePolicy.turnUserMessageId(eventData);
    if (
      eventUserMessageId &&
      eventUserMessageId !== entry.pendingRetryUserMessageId
    ) {
      return null;
    }

    const status = ports.failurePolicy.outcome(eventData);
    if (status === null) {
      appendRecentEvent(entry.recentFailureEvents, eventData);
      entry.sawAgentActivity ||= ports.failurePolicy.isAgentActivity(eventData);
      return null;
    }

    appendRecentEvent(entry.recentFailureEvents, eventData);
    const outcomeEvents = entry.recentFailureEvents;
    const sawAgentActivity =
      entry.sawAgentActivity || ports.failurePolicy.isAgentActivity(eventData);
    entry.recentFailureEvents = [];
    entry.sawAgentActivity = false;
    if (status === 'cancelled' || status === 'interrupted') return null;

    const generation = bumpGeneration(key);
    entry.originUserMessageId =
      eventUserMessageId ?? entry.pendingRetryUserMessageId;
    entry.pendingRetryUserMessageId = null;
    if (status === 'success') {
      deleteEntryWithoutGenerationBump(key, entry, true);
      return null;
    }

    if (!isTransientFailure(entry.target, entry.provider, outcomeEvents)) {
      const attention = nonRetryableFailureAttention(
        entry.target,
        entry.provider,
        outcomeEvents,
      );
      deleteEntryWithoutGenerationBump(key, entry, true);
      return attention;
    }
    if (sawAgentActivity) {
      entry.pinnedPrompt = policy.continuePrompt;
    }
    if (entry.attempt >= policy.maxAttempts) {
      entry.phase = 'exhausted';
      entry.nextRetryAt = null;
      emitEntryState(entry, true);
      return null;
    }

    entry.attempt += 1;
    armRetryTimer(key, entry, generation);
    return null;
  }

  function noteTurnEvent(
    target: ChatRetryTarget,
    provider: AgentProviderType,
    eventData: unknown,
  ): ChatRetryNonRetryableFailure | null {
    if (disposed || !ports.hostFacts.isRetryEligible(target)) return null;
    const key = chatKey(target);
    const entry = retryEntries.get(key);
    if (entry) {
      if (entry.phase === 'awaiting_outcome') {
        return handleAwaitingOutcome(key, entry, eventData);
      }
      return null;
    }

    if (pendingRetryStarts.has(key)) return null;

    const eventUserMessageId = ports.failurePolicy.turnUserMessageId(eventData);
    if (
      eventUserMessageId !== null &&
      ignoredRetryUserMessageIds.has(eventUserMessageId)
    ) {
      return null;
    }

    const recentAttempt = recentEventsByKey.get(key) ?? {
      events: [],
      sawAgentActivity: false,
    };
    appendRecentEvent(recentAttempt.events, eventData);
    recentAttempt.sawAgentActivity ||=
      ports.failurePolicy.isAgentActivity(eventData);
    recentEventsByKey.set(key, recentAttempt);
    const status = ports.failurePolicy.outcome(eventData);
    if (status === null) return null;

    recentEventsByKey.delete(key);
    if (status !== 'failure') return null;
    const attention = nonRetryableFailureAttention(
      target,
      provider,
      recentAttempt.events,
    );
    beginRetryCycle(
      target,
      provider,
      recentAttempt.events,
      recentAttempt.sawAgentActivity,
      eventUserMessageId,
    );
    return attention;
  }

  function cancel(
    target: ChatRetryTarget & { readonly userMessageId?: string },
    _reason: string,
  ): boolean {
    void _reason;
    const key = chatKey(target);
    const entry = retryEntries.get(key);
    const pending = pendingRetryStarts.get(key);
    const userMessageId = target.userMessageId;
    const cancelledRetryDispatch =
      typeof userMessageId === 'string' &&
      (entry?.pendingRetryUserMessageId === userMessageId ||
        ignoredRetryUserMessageIds.has(userMessageId));
    if (cancelledRetryDispatch && userMessageId) {
      ignoredRetryUserMessageIds.delete(userMessageId);
    }
    bumpGeneration(key);
    recentEventsByKey.delete(key);
    pendingRetryStarts.delete(key);
    if (entry) {
      if (entry.pendingRetryUserMessageId) {
        ignoreRetryUserMessageId(entry.pendingRetryUserMessageId);
      }
      deleteEntryWithoutGenerationBump(key, entry, true);
      return cancelledRetryDispatch;
    }
    if (pending && !disposed) {
      const pendingEntry: RetryEntry<Prompt> = {
        target: pending.target,
        originUserMessageId: pending.originUserMessageId,
        provider: pending.provider,
        phase: 'scheduled',
        attempt: 1,
        nextRetryAt: null,
        timer: null,
        pinnedPrompt: null,
        pendingRetryUserMessageId: null,
        sendAccepted: false,
        recentFailureEvents: [],
        sawAgentActivity: false,
      };
      emitEntryState(pendingEntry, false);
    }
    return cancelledRetryDispatch;
  }

  function cancelMatching(
    matches: (target: ChatRetryTarget) => boolean,
    reason: string,
  ): void {
    const targets = new Map<string, ChatRetryTarget>();
    for (const entry of Array.from(retryEntries.values())) {
      if (matches(entry.target)) {
        targets.set(chatKey(entry.target), entry.target);
      }
    }
    for (const pending of Array.from(pendingRetryStarts.values())) {
      if (matches(pending.target)) {
        targets.set(chatKey(pending.target), pending.target);
      }
    }
    for (const target of Array.from(targets.values())) {
      cancel(target, reason);
    }
  }

  function isWaiting(entry: RetryEntry<Prompt>): boolean {
    return (
      entry.phase === 'scheduled' ||
      entry.phase === 'dispatching' ||
      (entry.phase === 'awaiting_outcome' && !entry.sendAccepted)
    );
  }

  return {
    noteTurnEvent,
    snapshot: (): ChatRetrySnapshotEntry[] =>
      Array.from(retryEntries.values(), (entry) => ({
        ...entry.target,
        state: retryStateData(entry, true),
      })),
    hasActive: (target): boolean => {
      const key = chatKey(target);
      const entry = retryEntries.get(key);
      return (
        pendingRetryStarts.has(key) ||
        (entry !== undefined && entry.phase !== 'exhausted')
      );
    },
    hasWaiting: (matches): boolean =>
      Array.from(pendingRetryStarts.values()).some(({ target }) =>
        matches(target),
      ) ||
      Array.from(retryEntries.values()).some(
        (entry) => isWaiting(entry) && matches(entry.target),
      ),
    awaitsOutcomeOf: (target, userMessageId): boolean => {
      const entry = retryEntries.get(chatKey(target));
      return (
        entry?.phase === 'awaiting_outcome' &&
        entry.pendingRetryUserMessageId === userMessageId
      );
    },
    cancelForTurn: (target, userMessageId): boolean => {
      const key = chatKey(target);
      const entry = retryEntries.get(key);
      if (entry?.phase === 'exhausted') return false;
      if (
        entry?.pendingRetryUserMessageId !== userMessageId &&
        entry?.originUserMessageId !== userMessageId &&
        pendingRetryStarts.get(key)?.originUserMessageId !== userMessageId
      )
        return false;
      cancel(target, 'stop');
      return true;
    },
    cancel,
    cancelMatching,
    subscribeActivity: (listener): (() => void) => {
      retryActivityListeners.add(listener);
      for (const entry of Array.from(retryEntries.values())) {
        listener(
          entry.target,
          entry.phase !== 'exhausted',
          entry.pendingRetryUserMessageId ?? undefined,
        );
      }
      for (const pending of Array.from(pendingRetryStarts.values()))
        listener(pending.target, true);
      return (): void => {
        retryActivityListeners.delete(listener);
      };
    },
    dispose: (): void => {
      disposed = true;
      for (const entry of Array.from(retryEntries.values())) entry.timer?.();
      retryEntries.clear();
      pendingRetryStarts.clear();
      recentEventsByKey.clear();
      generationByKey.clear();
      ignoredRetryUserMessageIds.clear();
      retryActivityListeners.clear();
    },
  };
}
