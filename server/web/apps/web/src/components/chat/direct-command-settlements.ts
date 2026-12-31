import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';

export const MAX_DIRECT_SETTLED = 100;

export const WORKTREE_REMOVAL_FAILED =
  "Couldn't remove this worktree. Try again.";

export type DirectSettlement =
  | { readonly ok: true; readonly result?: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

export interface DirectSettlements<Owner> {
  readonly owner: Owner;
  readonly epoch: number;
  readonly entries: readonly (readonly [string, DirectSettlement])[];
}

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
