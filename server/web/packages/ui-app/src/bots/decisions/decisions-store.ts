'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { BotDecisionAnswerOutcome, BotsClient } from '@canopy/app-core';
import type {
  BotDecisionAnswer,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import { createDecisionDrafts, type DecisionDrafts } from './decision-drafts';
import {
  latestAnswer,
  nextSnoozeEnd,
  waitingDecisionCount,
} from './decisions-model';

export const DECISION_UNDO_MS = 5_000;

const SENT_SHOWN_MS = 4_000;

const ANSWER_WAIT_MS = 30_000;

export type DecisionsStatus = 'loading' | 'ready' | 'failed' | 'unsupported';

export interface DecisionAnswerAttempt {
  readonly decisionId: string;
  readonly botId: string;
  readonly revision: number;
  readonly answer: BotDecisionAnswer;
  readonly answeredAt: number;
}

export interface PendingDecisionAnswer extends DecisionAnswerAttempt {
  readonly sendsAt: number;
}

export type DecisionSendOutcome =
  | {
      readonly kind:
        | 'sending'
        | 'sent'
        | 'undeliverable'
        | 'changed'
        | 'refused';
      readonly attempt: DecisionAnswerAttempt;
    }
  | {
      readonly kind: 'failed';
      readonly attempt: DecisionAnswerAttempt;
      readonly unconfirmed?: true;
    };

export interface DecisionsSnapshot {
  readonly status: DecisionsStatus;
  readonly decisions: readonly BotDecisionView[];
  readonly pending: ReadonlyMap<string, PendingDecisionAnswer>;
  readonly outcomes: ReadonlyMap<string, DecisionSendOutcome>;
}

export interface DecisionsStore {
  readonly drafts: DecisionDrafts;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => DecisionsSnapshot;
  readonly refresh: () => void;
  readonly answer: (
    decision: BotDecisionView,
    answer: BotDecisionAnswer,
  ) => void;
  readonly answerNow: (
    decision: BotDecisionView,
    answer: BotDecisionAnswer,
  ) => Promise<DecisionSendOutcome['kind']>;
  readonly retry: (decisionId: string) => void;
  readonly undo: (decisionId: string) => void;
  readonly sendNow: (decisionId: string) => void;
  readonly clearOutcome: (decisionId: string) => void;
}

const UNSUPPORTED: DecisionsSnapshot = {
  status: 'unsupported',
  decisions: [],
  pending: new Map(),
  outcomes: new Map(),
};

function projectedAnswer(
  decision: BotDecisionView,
  { answer, answeredAt }: DecisionAnswerAttempt,
): BotDecisionView {
  const at = new Date(answeredAt).toISOString();
  switch (answer.kind) {
    case 'hold':
      return { ...decision, state: 'held', snoozedUntil: null, updatedAt: at };
    case 'snooze':
      return {
        ...decision,
        state: 'open',
        snoozedUntil: answer.until,
        updatedAt: at,
      };
    case 'approve_recommended':
    case 'approve_with_changes':
      return { ...decision, state: 'answered', closedAt: at, updatedAt: at };
  }
}

export function unsettledAttempt(
  snapshot: DecisionsSnapshot,
  decision: BotDecisionView,
): DecisionAnswerAttempt | null {
  const outcome = snapshot.outcomes.get(decision.decisionId);
  const attempt =
    snapshot.pending.get(decision.decisionId) ??
    (outcome?.kind === 'sending' || outcome?.kind === 'sent'
      ? outcome.attempt
      : undefined);
  return attempt?.revision === decision.revision ? attempt : null;
}

export function projectDecisions(
  snapshot: DecisionsSnapshot,
): BotDecisionView[] {
  return snapshot.decisions.map((decision) => {
    const attempt = unsettledAttempt(snapshot, decision);
    return attempt === null ? decision : projectedAnswer(decision, attempt);
  });
}

function createDecisionsStore(bots: BotsClient): DecisionsStore {
  const drafts = createDecisionDrafts();
  const listeners = new Set<() => void>();
  const waiters = new Set<() => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let snapshot: DecisionsSnapshot = {
    status: 'loading',
    decisions: [],
    pending: new Map(),
    outcomes: new Map(),
  };
  let reading = false;
  let readAgain = false;
  let unsubscribeClient: (() => void) | null = null;

  const emit = (next: Partial<DecisionsSnapshot>): void => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) listener();
    for (const waiter of [...waiters]) waiter();
  };

  const refresh = (): void => {
    if (reading) {
      readAgain = true;
      return;
    }
    const read = bots.botDecisions?.();
    if (read === undefined) {
      emit({ status: 'unsupported', decisions: [] });
      return;
    }
    reading = true;
    void read
      .catch(() => null)
      .then((reply) => {
        reading = false;
        if (reply === null) {
          if (snapshot.status !== 'ready') emit({ status: 'failed' });
        } else if (reply.status === 'unsupported') {
          emit({ status: 'unsupported', decisions: [] });
        } else {
          emit({ status: 'ready', decisions: reply.decisions });
        }
        if (readAgain) {
          readAgain = false;
          refresh();
        }
      });
  };

  const setOutcome = (
    decisionId: string,
    outcome: DecisionSendOutcome | null,
  ): void => {
    const outcomes = new Map(snapshot.outcomes);
    if (outcome === null) outcomes.delete(decisionId);
    else outcomes.set(decisionId, outcome);
    emit({ outcomes });
  };

  const replaceDecision = (decision: BotDecisionView): void =>
    emit({
      decisions: snapshot.decisions.map((candidate) =>
        candidate.decisionId === decision.decisionId ? decision : candidate,
      ),
    });

  const settleSent = (attempt: DecisionAnswerAttempt): void => {
    const { decisionId } = attempt;
    const outcome: DecisionSendOutcome = { kind: 'sent', attempt };
    setOutcome(decisionId, outcome);
    drafts.clear(decisionId);
    setTimeout(() => {
      const decision = snapshot.decisions.find(
        (candidate) => candidate.decisionId === decisionId,
      );
      const undeliverable =
        decision !== undefined &&
        latestAnswer(decision)?.delivery.state === 'undeliverable';
      if (snapshot.outcomes.get(decisionId) !== outcome) return;
      setOutcome(
        decisionId,
        undeliverable ? { kind: 'undeliverable', attempt } : null,
      );
    }, SENT_SHOWN_MS);
  };

  const settleUnknown = (
    attempt: DecisionAnswerAttempt,
    sentAt: number,
  ): void => {
    const { decisionId } = attempt;
    void (bots.botDecisions?.() ?? Promise.resolve(null))
      .catch(() => null)
      .then((reply) => {
        const unread = reply === null || reply.status === 'unsupported';
        const fresh = unread
          ? undefined
          : reply.decisions.find(
              (candidate) => candidate.decisionId === decisionId,
            );
        const latest = fresh === undefined ? null : latestAnswer(fresh);
        if (fresh !== undefined) replaceDecision(fresh);
        if (unread)
          setOutcome(decisionId, {
            kind: 'failed',
            attempt,
            unconfirmed: true,
          });
        else if (fresh?.revision === attempt.revision)
          setOutcome(decisionId, { kind: 'failed', attempt });
        else if (
          latest !== null &&
          latest.answer.kind === attempt.answer.kind &&
          Date.parse(latest.answeredAt) >= sentAt - DECISION_UNDO_MS
        )
          settleSent(attempt);
        else setOutcome(decisionId, { kind: 'changed', attempt });
        refresh();
      });
  };

  const flushPending = (): void => {
    for (const decisionId of [...snapshot.pending.keys()]) send(decisionId);
  };

  const send = (decisionId: string): void => {
    const pending = snapshot.pending.get(decisionId);
    const timer = timers.get(decisionId);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(decisionId);
    if (pending === undefined) return;
    const attempt: DecisionAnswerAttempt = {
      decisionId,
      botId: pending.botId,
      revision: pending.revision,
      answer: pending.answer,
      answeredAt: pending.answeredAt,
    };
    const remaining = new Map(snapshot.pending);
    remaining.delete(decisionId);
    if (bots.answerBotDecision === undefined) {
      emit({ pending: remaining });
      setOutcome(decisionId, { kind: 'failed', attempt });
      return;
    }
    const outcomes = new Map(snapshot.outcomes);
    outcomes.set(decisionId, { kind: 'sending', attempt });
    emit({ pending: remaining, outcomes });
    const sentAt = Date.now();
    void bots
      .answerBotDecision({
        botId: attempt.botId,
        decisionId,
        expectedRevision: attempt.revision,
        answer: attempt.answer,
      })
      .catch((): BotDecisionAnswerOutcome => ({ ok: false, reason: 'failed' }))
      .then((outcome) => {
        if (outcome.ok) {
          replaceDecision(outcome.decision);
          settleSent(attempt);
        } else if (outcome.reason === 'changed') {
          setOutcome(decisionId, { kind: 'changed', attempt });
        } else if (outcome.reason === 'refused') {
          setOutcome(decisionId, { kind: 'refused', attempt });
        } else if (outcome.reason === 'unknown') {
          settleUnknown(attempt, sentAt);
          return;
        } else {
          setOutcome(decisionId, { kind: 'failed', attempt });
        }
        refresh();
      });
  };

  const hold = (attempt: Omit<DecisionAnswerAttempt, 'answeredAt'>): void => {
    const { decisionId } = attempt;
    const answeredAt = Date.now();
    const existing = timers.get(decisionId);
    if (existing !== undefined) clearTimeout(existing);
    const pending = new Map(snapshot.pending);
    pending.set(decisionId, {
      ...attempt,
      answeredAt,
      sendsAt: answeredAt + DECISION_UNDO_MS,
    });
    const outcomes = new Map(snapshot.outcomes);
    outcomes.delete(decisionId);
    emit({ pending, outcomes });
    timers.set(
      decisionId,
      setTimeout(() => send(decisionId), DECISION_UNDO_MS),
    );
  };

  return {
    drafts,
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        unsubscribeClient = bots.subscribe(refresh);
        if (typeof window !== 'undefined')
          window.addEventListener('pagehide', flushPending);
        refresh();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribeClient?.();
          unsubscribeClient = null;
          if (typeof window !== 'undefined')
            window.removeEventListener('pagehide', flushPending);
        }
      };
    },
    getSnapshot: () => snapshot,
    refresh,
    answer(decision, answer) {
      if (snapshot.outcomes.get(decision.decisionId)?.kind === 'sending')
        return;
      hold({
        decisionId: decision.decisionId,
        botId: decision.botId,
        revision: decision.revision,
        answer,
      });
    },
    answerNow(decision, answer) {
      const { decisionId } = decision;
      const sending = snapshot.outcomes.get(decisionId)?.kind === 'sending';
      if (!sending) {
        hold({
          decisionId,
          botId: decision.botId,
          revision: decision.revision,
          answer,
        });
        send(decisionId);
      }
      return new Promise((resolve) => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const settle = (): void => {
          const outcome = snapshot.outcomes.get(decisionId);
          if (outcome === undefined || outcome.kind === 'sending') return;
          clearTimeout(timeout);
          waiters.delete(settle);
          resolve(outcome.kind);
        };
        waiters.add(settle);
        settle();
        if (waiters.has(settle))
          timeout = setTimeout(() => {
            waiters.delete(settle);
            resolve('sending');
          }, ANSWER_WAIT_MS);
      });
    },
    retry(decisionId) {
      const outcome = snapshot.outcomes.get(decisionId);
      if (outcome?.kind === 'failed') hold(outcome.attempt);
    },
    undo(decisionId) {
      const timer = timers.get(decisionId);
      if (timer !== undefined) clearTimeout(timer);
      timers.delete(decisionId);
      if (!snapshot.pending.has(decisionId)) return;
      const pending = new Map(snapshot.pending);
      pending.delete(decisionId);
      emit({ pending });
    },
    sendNow: send,
    clearOutcome: (decisionId) => setOutcome(decisionId, null),
  };
}

const stores = new WeakMap<BotsClient, DecisionsStore>();

export function decisionsStoreFor(
  bots: BotsClient | undefined,
): DecisionsStore | null {
  if (bots?.botDecisions === undefined) return null;
  const existing = stores.get(bots);
  if (existing !== undefined) return existing;
  const created = createDecisionsStore(bots);
  stores.set(bots, created);
  return created;
}

const noopSubscribe = (): (() => void) => () => undefined;
const unsupported = (): DecisionsSnapshot => UNSUPPORTED;

export function useDecisionsSnapshot(
  store: DecisionsStore | null,
): DecisionsSnapshot {
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? unsupported,
    store?.getSnapshot ?? unsupported,
  );
}

const MINUTE = 60_000;

export function useDecisionClock(
  decisions: readonly BotDecisionView[],
): number {
  const [now, setNow] = useState(() => Date.now());
  const snoozeEnd = nextSnoozeEnd(decisions, now);
  useEffect(() => {
    const untilSnoozeEnds =
      snoozeEnd === null
        ? MINUTE
        : Math.max(1_000, snoozeEnd - Date.now() + 250);
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(MINUTE, untilSnoozeEnds),
    );
    return (): void => clearTimeout(timer);
  }, [now, snoozeEnd]);
  return now;
}

export function useWaitingDecisionCount(
  bots: BotsClient | undefined,
): number | null {
  const store = decisionsStoreFor(bots);
  const snapshot = useDecisionsSnapshot(store);
  const decisions = projectDecisions(snapshot);
  const now = useDecisionClock(decisions);
  if (snapshot.status !== 'ready') return null;
  return waitingDecisionCount(decisions, now);
}
