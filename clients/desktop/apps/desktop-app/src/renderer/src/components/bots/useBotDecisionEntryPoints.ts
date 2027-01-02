import { useEffect, useMemo, useRef } from 'react';
import { create } from 'zustand';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  DECISIONS_COPY,
  approveRecommendedAnswer,
  decisionIsSnoozed,
  decisionWaitsForPerson,
  decisionLinksWorktree,
  decisionsStoreFor,
  hasUnsentAnswer,
  projectDecisions,
  recommendedOptionLabel,
  requestDecisionFocus,
  useDecisionClock,
  useDecisionsSnapshot,
  waitingDecisionWorktreeLinks,
  type DecisionWorktreeLink,
  type DecisionWorktreeRow,
  type DecisionsStore,
} from '@canopy/ui-app/bots/decisions';
import { useIsPageAvailable } from '@/lib/navigation/page-availability';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { addToast, revokeToastsByKey } from '@/stores/toastStore';
import { FALLBACK_BOT_NAME, botNameOf } from './useBotSignInNotifications';

type ObservedDecision = 'waiting' | 'snoozed' | 'other';

const NO_LINKS: readonly DecisionWorktreeLink[] = [];

const RECENTLY_OPENED_MS = 10 * 60_000;

const useWaitingDecisionWorktreesStore = create<{
  readonly links: readonly DecisionWorktreeLink[];
}>(() => ({ links: NO_LINKS }));

export function useWorktreeHasWaitingDecision(
  row: DecisionWorktreeRow,
): boolean {
  return useWaitingDecisionWorktreesStore((state) =>
    decisionLinksWorktree(state.links, row),
  );
}

export function openBotDecision(decisionId: string): void {
  requestDecisionFocus({ decisionId });
  useNavigationStore.getState().navigate('decisions');
}

function notificationKey(decisionId: string): string {
  return `bot-decision:${decisionId}`;
}

function observe(decision: BotDecisionView, now: number): ObservedDecision {
  if (decisionWaitsForPerson(decision, now)) return 'waiting';
  return decision.state === 'open' && decisionIsSnoozed(decision, now)
    ? 'snoozed'
    : 'other';
}

async function approveFromNotification(
  store: DecisionsStore,
  decisionId: string,
  shownRevision: number,
): Promise<void> {
  const latest = store
    .getSnapshot()
    .decisions.find((decision) => decision.decisionId === decisionId);
  if (
    latest === undefined ||
    latest.state !== 'open' ||
    latest.revision !== shownRevision ||
    hasUnsentAnswer(store.drafts.getSnapshot(), latest)
  ) {
    openBotDecision(decisionId);
    return;
  }
  const outcome = await store.answerNow(
    latest,
    approveRecommendedAnswer({ note: '', comments: [] }),
  );
  if (outcome !== 'sent') openBotDecision(decisionId);
}

export function notifyBotDecision(
  store: DecisionsStore,
  decision: BotDecisionView,
  botName: string,
): void {
  const { decisionId, revision } = decision;
  const open = (): void => openBotDecision(decisionId);
  const recommendation = recommendedOptionLabel(decision.content);
  const openAction = {
    label: DECISIONS_COPY.notification.open,
    testId: 'bot-decision-notification-open',
    onClick: open,
  };
  addToast(
    DECISIONS_COPY.notification.body(decision.content.title, recommendation),
    'info',
    open,
    {
      key: notificationKey(decisionId),
      category: 'Bot Decision',
      title: DECISIONS_COPY.notification.title(botName),
      keepUntilDismissed: true,
      blockMessageFromReplay: true,
      ...(recommendation === null
        ? { action: openAction }
        : {
            secondaryAction: openAction,
            action: {
              label: DECISIONS_COPY.approve,
              testId: 'bot-decision-notification-approve',
              busyLabel: DECISIONS_COPY.notification.approving,
              onClick: (): Promise<void> =>
                approveFromNotification(store, decisionId, revision),
            },
          }),
    },
  );
}

function revokeNotified(notified: Set<string>): void {
  for (const decisionId of notified)
    revokeToastsByKey(notificationKey(decisionId));
  notified.clear();
}

export function useBotDecisionEntryPoints(): void {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const decisionsEnabled = useIsPageAvailable('decisions');
  const client = useOptionalCanopyClient();
  const bots =
    botsEnabled && decisionsEnabled && client?.capabilities.bots === true
      ? client.bots
      : undefined;
  const store = decisionsStoreFor(bots);
  const snapshot = useDecisionsSnapshot(store);
  const decisions = useMemo(() => projectDecisions(snapshot), [snapshot]);
  const now = useDecisionClock(decisions);
  const ready = store !== null && snapshot.status === 'ready';
  const observed = useRef<Map<string, ObservedDecision> | null>(null);
  const launched = useRef(false);
  const notified = useRef(new Set<string>());

  useEffect(() => {
    useWaitingDecisionWorktreesStore.setState({
      links: ready ? waitingDecisionWorktreeLinks(decisions, now) : NO_LINKS,
    });
  }, [decisions, now, ready]);

  useEffect(() => {
    if (!ready || store === null) {
      revokeNotified(notified.current);
      observed.current = null;
      return;
    }
    const previous = observed.current;
    const next = new Map<string, ObservedDecision>();
    for (const decision of snapshot.decisions)
      next.set(decision.decisionId, observe(decision, now));
    const stillShown = new Set<string>();
    for (const decision of decisions) {
      const waiting = decisionWaitsForPerson(decision, now);
      if (
        waiting ||
        snapshot.outcomes.get(decision.decisionId)?.kind === 'sending'
      )
        stillShown.add(decision.decisionId);
      const before = previous?.get(decision.decisionId);
      const arrived =
        previous === null
          ? !launched.current &&
            now - Date.parse(decision.snoozedUntil ?? decision.openedAt) <
              RECENTLY_OPENED_MS
          : before === undefined || before === 'snoozed';
      if (waiting && arrived) {
        notified.current.add(decision.decisionId);
        void botNameOf(bots, decision.botId)
          .catch((error: unknown): string => {
            reportClientAppError(error);
            return FALLBACK_BOT_NAME;
          })
          .then((botName) => {
            if (notified.current.has(decision.decisionId))
              notifyBotDecision(store, decision, botName);
          })
          .catch(reportClientAppError);
      }
    }
    for (const decisionId of notified.current) {
      if (stillShown.has(decisionId)) continue;
      notified.current.delete(decisionId);
      revokeToastsByKey(notificationKey(decisionId));
    }
    observed.current = next;
    launched.current = true;
  }, [bots, decisions, now, ready, snapshot, store]);

  useEffect(() => {
    const shown = notified.current;
    return (): void => {
      revokeNotified(shown);
      useWaitingDecisionWorktreesStore.setState({ links: NO_LINKS });
    };
  }, []);
}
