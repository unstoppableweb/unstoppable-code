import type {
  AgentAuditEntry,
  AgentAuditEventType,
  AgentAuditStatus,
} from '@canopy/desktop-shared/types';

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

export type AuditEntryEnqueueCause = 'subagent_ended';

export interface AuditEntryEnqueuedEvent {
  readonly eventType: AgentAuditEventType;
  readonly status: AgentAuditStatus;
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly chatId?: string;
  readonly pipelineExecutionId?: string;
  readonly cause?: AuditEntryEnqueueCause;
}

export type AuditEntryEnqueuedListener = (
  event: AuditEntryEnqueuedEvent,
) => void;

const enqueuedListeners = new Set<AuditEntryEnqueuedListener>();

export function onAuditEntryEnqueued(
  listener: AuditEntryEnqueuedListener,
): () => void {
  enqueuedListeners.add(listener);
  return (): void => {
    enqueuedListeners.delete(listener);
  };
}

export function notifyAuditEntryEnqueued(
  entry: AgentAuditEntry,
  cause?: AuditEntryEnqueueCause,
): void {
  if (enqueuedListeners.size === 0) return;
  const event: AuditEntryEnqueuedEvent = {
    eventType: entry.eventType,
    status: entry.status,
    ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
    ...(entry.worktreeId !== undefined ? { worktreeId: entry.worktreeId } : {}),
    ...(entry.chatId !== undefined ? { chatId: entry.chatId } : {}),
    ...(entry.pipelineExecutionId !== undefined
      ? { pipelineExecutionId: entry.pipelineExecutionId }
      : {}),
    ...(cause !== undefined ? { cause } : {}),
  };
  enqueuedListeners.forEach((listener): void => {
    try {
      listener(event);
    } catch {}
  });
}
