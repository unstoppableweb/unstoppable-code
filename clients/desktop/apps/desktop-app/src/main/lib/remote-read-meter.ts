import type { RemoteReadPhaseSummaryRow } from '@canopy/execution-engine/types/observability';

/**
 * Timings of the reads Remote Control controllers make this computer run,
 * reported in each host session's `remote_request_summary`. Process-wide: a
 * tunneled IPC call reaches its handler through the bridge window, which
 * drops the async context, so a phase cannot be tied to the session whose
 * request started it. Nothing is recorded while no host session is open.
 */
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

/** Counts one open host session; the returned release is idempotent. */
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

/** Times one read phase while a host session is open. */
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

/** Adds file bytes a metered phase read; counted apart from its calls. */
export function recordRemoteReadBytes(
  phase: RemoteReadPhase,
  bytes: number,
): void {
  if (openSessions === 0) return;
  totalsFor(phase).bytes += bytes;
}

/** The phases since the last drain, heaviest total first; then resets. */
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
