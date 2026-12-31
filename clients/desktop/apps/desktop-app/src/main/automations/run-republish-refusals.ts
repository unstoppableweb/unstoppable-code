import { logMainProcessWarn } from '../lib/main-process-logging';

const OPEN_MAX = 256;
const SETTLED_MAX = 64;

interface Refusal {
  readonly activityId: string;
  readonly error: string;
  readonly at: number;
}

export interface RunRepublishRefusal {
  readonly key: string;
  readonly error: string;
}

const open = new Map<string, Refusal>();
const settled = new Map<string, string>();

const executionKey = (executionId: string): string =>
  `execution:${executionId}`;

function refusalKey(
  activityId: string,
  executionId: string | undefined,
): string {
  return executionId === undefined
    ? `automation:${activityId}`
    : executionKey(executionId);
}

export function recordRunRepublishOutcome(
  activityId: string,
  executionId: string | undefined,
  notPublished: string | null,
): void {
  const key = refusalKey(activityId, executionId);
  open.delete(key);
  if (notPublished === null) {
    if (executionId !== undefined) settled.delete(executionId);
    return;
  }
  open.set(key, { activityId, error: notPublished, at: Date.now() });
  for (const [oldest, dropped] of open) {
    if (open.size <= OPEN_MAX) break;
    open.delete(oldest);
    logMainProcessWarn(
      `[automations] Dropped the oldest unsettled republish refusal (automation ${dropped.activityId}); its run settles without it.`,
    );
  }
}

export function findRunRepublishRefusal(run: {
  readonly activityId: string;
  readonly startedAt: string;
  readonly executionId: string | undefined;
}): RunRepublishRefusal | undefined {
  if (run.executionId !== undefined) {
    const key = refusalKey(run.activityId, run.executionId);
    const byExecution = open.get(key);
    if (byExecution) return { key, error: byExecution.error };
  }
  const key = refusalKey(run.activityId, undefined);
  const byActivity = open.get(key);
  return byActivity && byActivity.at >= Date.parse(run.startedAt)
    ? { key, error: byActivity.error }
    : undefined;
}

export function settleRunRepublishRefusal(
  refusal: RunRepublishRefusal,
  executionId: string | undefined,
): void {
  open.delete(refusal.key);
  if (executionId === undefined) return;
  settled.delete(executionId);
  settled.set(executionId, refusal.error);
  for (const oldest of settled.keys()) {
    if (settled.size <= SETTLED_MAX) break;
    settled.delete(oldest);
  }
}

export function executionNotPublished(executionId: string): string | undefined {
  return open.get(executionKey(executionId))?.error ?? settled.get(executionId);
}
