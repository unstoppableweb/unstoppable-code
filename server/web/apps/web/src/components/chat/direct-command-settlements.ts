// ---------------------------------------------------------------------------
// Settled commands on a direct Remote Control session (CAN-7438).
//
// A Portal session streamed each command's completion into the shell state
// (`completedCommandIds`, `completedCommandResults`, `failedCommandErrors`),
// and the web's removal and archive flows wait on those fields. A direct
// session answers on the command's own promise instead, so it keeps this
// bounded record of what settled during the current session epoch and
// projects it into the same fields. The record belongs to one child and one
// epoch: it is dropped when the session closes, like the session's other
// projections.
// ---------------------------------------------------------------------------

import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';

/**
 * Settled commands remembered for one session epoch. Eviction only drops ids
 * nobody reads: a worktree archive's id settles before its receipt returns,
 * and an overview id when its read lands, and each waiter reads the shell
 * state on the next render (the removal and archive waiters also check it
 * when they start waiting). An id would have to be followed by 100 other
 * settlements before that render to be evicted unread.
 */
export const MAX_DIRECT_SETTLED = 100;

export const WORKTREE_REMOVAL_FAILED =
  "Couldn't remove this worktree. Try again.";

export type DirectSettlement =
  | { readonly ok: true; readonly result?: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

export interface DirectSettlements<Owner> {
  readonly owner: Owner;
  readonly epoch: number;
  /** Oldest first, at most `MAX_DIRECT_SETTLED`. */
  readonly entries: readonly (readonly [string, DirectSettlement])[];
}

/** `record` with `commandId` settled, starting a new record for a new owner or epoch. */
export function recordDirectSettlement<Owner>(
  record: DirectSettlements<Owner> | null,
  owner: Owner,
  epoch: number,
  commandId: string,
  settlement: DirectSettlement,
): DirectSettlements<Owner> {
  const current =
    record !== null && record.owner === owner && record.epoch === epoch
      ? record.entries
      : [];
  const entry: readonly [string, DirectSettlement] = [commandId, settlement];
  const entries = [...current.filter(([id]) => id !== commandId), entry].slice(
    -MAX_DIRECT_SETTLED,
  );
  return { owner, epoch, entries };
}

/** The shell state with the record's settled commands added. */
export function withDirectSettlements(
  state: RemoteControlSessionShellState,
  entries: DirectSettlements<unknown>['entries'],
): RemoteControlSessionShellState {
  if (entries.length === 0) return state;
  const completed: string[] = [];
  const results: Record<string, Record<string, unknown>> = {};
  const failed: Record<string, string> = {};
  for (const [commandId, settlement] of entries) {
    if (!settlement.ok) {
      failed[commandId] = settlement.error;
      continue;
    }
    completed.push(commandId);
    if (settlement.result !== undefined) results[commandId] = settlement.result;
  }
  return {
    ...state,
    completedCommandIds: [...state.completedCommandIds, ...completed],
    completedCommandResults: { ...state.completedCommandResults, ...results },
    failedCommandErrors: { ...state.failedCommandErrors, ...failed },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * How a worktree archive's answer settles. A typed refusal completes with
 * its answer, which the refusal readers turn into a discard offer or a
 * message. An untyped `success: false` (the answer without a refusal, which
 * a caller gets when it doesn't ask for `typedRefusal`, such as a batch
 * removal while `worktreeRecovery` is off) fails with its first warning.
 */
export function worktreeArchiveSettlement(answer: unknown): DirectSettlement {
  if (!isRecord(answer)) return { ok: true };
  if (answer.success === false && answer.refusal === undefined) {
    const warnings = Array.isArray(answer.warnings) ? answer.warnings : [];
    const first: unknown = warnings[0];
    return {
      ok: false,
      error:
        typeof first === 'string' && first.trim() !== ''
          ? first
          : WORKTREE_REMOVAL_FAILED,
    };
  }
  return { ok: true, result: answer };
}
