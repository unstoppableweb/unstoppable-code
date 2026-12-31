'use client';

import { useMemo } from 'react';
import type { BotsClient } from '@canopy/app-core';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import {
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
