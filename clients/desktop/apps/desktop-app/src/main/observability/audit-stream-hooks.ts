export interface AuditDayFileIdentity {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino?: number;
}

export function sameAuditDayFileIdentity(
  left: AuditDayFileIdentity,
  right: AuditDayFileIdentity,
): boolean {
  if (left.size !== right.size || left.mtimeMs !== right.mtimeMs) return false;
  const leftIno = left.ino === 0 ? undefined : left.ino;
  const rightIno = right.ino === 0 ? undefined : right.ino;
  return (
    leftIno === undefined || rightIno === undefined || leftIno === rightIno
  );
}

export type AuditDayPruneGuard = (
  dayFilename: string,
) => Promise<AuditDayFileIdentity | null>;

export type AuditDayPruneDecision =
  | { readonly prune: false }
  | { readonly prune: true; readonly verified?: AuditDayFileIdentity };

let pruneGuard: AuditDayPruneGuard | null = null;

export function setAuditDayPruneGuard(guard: AuditDayPruneGuard | null): void {
  pruneGuard = guard;
}

export async function mayPruneAuditDayFile(options: {
  readonly dayFilename: string;
  readonly fileDayTime: number;
  readonly cutoffTime: number;
  readonly retentionDays: number;
}): Promise<AuditDayPruneDecision> {
  const guard = pruneGuard;
  if (guard === null) return { prune: true };
  let consumed: AuditDayFileIdentity | null = null;
  try {
    consumed = await guard(options.dayFilename);
  } catch {
    consumed = null;
  }
  if (consumed !== null) return { prune: true, verified: consumed };
  const graceMs = Math.max(1, options.retentionDays) * 24 * 60 * 60 * 1000;
  return options.fileDayTime < options.cutoffTime - graceMs
    ? { prune: true }
    : { prune: false };
}
