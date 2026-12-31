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
