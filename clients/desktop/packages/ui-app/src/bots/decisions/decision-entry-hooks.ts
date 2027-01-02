'use client';

import { useMemo } from 'react';
import type { BotsClient } from '@canopy/app-core';
import {
  botWorkDecisionWaits,
  type BotDecisionView,
  type BotWorkDecisionWaits,
} from '@canopy/protocol/canopy-core';
import {
  decisionIsAnswerable,
  waitingDecisionWorktreeLinks,
  waitingDecisionsByBot,
  type DecisionWorktreeLink,
} from './decisions-model';
import {
  decisionsStoreFor,
  projectDecisions,
  useDecisionClock,
  useDecisionsSnapshot,
} from './decisions-store';

function useReadyDecisions(bots: BotsClient | undefined): {
  readonly decisions: readonly BotDecisionView[];
  readonly now: number;
} | null {
  const store = decisionsStoreFor(bots);
  const snapshot = useDecisionsSnapshot(store);
  const decisions = useMemo(() => projectDecisions(snapshot), [snapshot]);
  const now = useDecisionClock(decisions);
  return useMemo(
    () => (snapshot.status === 'ready' ? { decisions, now } : null),
    [decisions, now, snapshot.status],
  );
}

export function useWaitingDecisionsByBot(
  bots: BotsClient | undefined,
): ReadonlyMap<string, number> | null {
  const ready = useReadyDecisions(bots);
  return useMemo(
    () =>
      ready === null ? null : waitingDecisionsByBot(ready.decisions, ready.now),
    [ready],
  );
}

export function useWaitingDecisionWorktreeLinks(
  bots: BotsClient | undefined,
): readonly DecisionWorktreeLink[] | null {
  const ready = useReadyDecisions(bots);
  return useMemo(
    () =>
      ready === null
        ? null
        : waitingDecisionWorktreeLinks(ready.decisions, ready.now),
    [ready],
  );
}

export interface BotWorkDecisions {
  readonly decisionWaits: BotWorkDecisionWaits;
  readonly decisionIdFor: (itemId: string) => string | null;
}

export function useBotWorkDecisions(
  bots: BotsClient | undefined,
  botId: string,
): BotWorkDecisions | null {
  const { status } = useDecisionsSnapshot(decisionsStoreFor(bots));
  const ready = useReadyDecisions(bots);
  return useMemo(() => {
    if (status === 'unsupported' || status === 'failed') return null;
    const open = (ready?.decisions ?? []).filter(
      (decision) => decision.botId === botId && decisionIsAnswerable(decision),
    );
    return {
      decisionWaits: botWorkDecisionWaits(open, ready?.now ?? 0),
      decisionIdFor: (itemId) =>
        open.find((decision) =>
          decision.content.links.workItemIds?.includes(itemId),
        )?.decisionId ?? null,
    };
  }, [botId, ready, status]);
}
