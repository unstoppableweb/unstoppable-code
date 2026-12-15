/*
 * The identity of an audit day file the cost index consumed, as Electron
 * main's audit retention compares it before it deletes the file
 * (main/observability/audit-stream-hooks.ts holds the same rule).
 */

export interface AuditDayFileIdentity {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino?: number;
}

/** An inode of 0 is no identity: some filesystems report it for every file. */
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
