import type { RemoteReadPhaseSummaryRow } from '@canopy/execution-engine/types/observability';

export type RemoteReadPhase =
  | 'snapshot.discovery'
  | 'snapshot.entities'
  | 'snapshot.standaloneChats'
  | 'snapshot.chatSummaries'
  | 'snapshot.catalog'
  | 'activity.plans'
  | 'activity.scripts'
  | 'activity.hooks'
  | 'activity.pipelines'
  | 'activity.summary'
  | 'scriptActions.state';

interface PhaseTotals {
  calls: number;
  totalMs: number;
  maxMs: number;
  bytes: number;
}

let openSessions = 0;
let phases = new Map<RemoteReadPhase, PhaseTotals>();

function totalsFor(phase: RemoteReadPhase): PhaseTotals {
  let totals = phases.get(phase);
  if (!totals) {
    totals = { calls: 0, totalMs: 0, maxMs: 0, bytes: 0 };
    phases.set(phase, totals);
  }
  return totals;
}

export function openRemoteReadMeter(): () => void {
  openSessions += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openSessions -= 1;
    if (openSessions === 0) phases = new Map();
  };
}

export async function meterRemoteRead<T>(
  phase: RemoteReadPhase,
  read: () => Promise<T>,
): Promise<T> {
  if (openSessions === 0) return read();
  const startedAt = performance.now();
  try {
    return await read();
  } finally {
    const ms = performance.now() - startedAt;
    const totals = totalsFor(phase);
    totals.calls += 1;
    totals.totalMs += ms;
    totals.maxMs = Math.max(totals.maxMs, ms);
  }
}

export function drainRemoteReadPhases(): RemoteReadPhaseSummaryRow[] {
  const drained = phases;
  phases = new Map();
  return [...drained]
    .map(([phase, totals]) => ({
      phase,
      calls: totals.calls,
      totalMs: Math.round(totals.totalMs),
      maxMs: Math.round(totals.maxMs),
      bytes: totals.bytes,
    }))
    .sort((a, b) => b.totalMs - a.totalMs);
}
