import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * Republish refusals of automation runs that haven't ended yet (CAN-10634):
 * a run whose workflow succeeded without updating the artifact its
 * automation keeps up to date failed. Keyed by the pipeline agent step's
 * execution, or by the automation for a chat turn, which can't name its run.
 * Each outcome replaces the last under its own key; one key never clears
 * another's refusal, so where a run can't be told apart a failed run wins
 * over a false success. A chat turn's refusal counts for the automation's
 * unsettled runs that started before it, and the first of them to settle
 * consumes it: best effort when runs of one automation overlap. A watcher
 * reads only execution-keyed refusals, so a converted chat automation's
 * chat-turn refusal reaches it once that run has settled.
 *
 * Held in main's memory: a run the app quits before it settles is settled
 * without its refusal. A settled refusal stays readable for a short while,
 * so an `automation_run` watcher that fires after settlement still reports
 * the run as failed.
 */

/** Unsettled refusals; past it the oldest is dropped with a warning. */
const OPEN_MAX = 256;
/** Settled refusals kept for watchers that fire after settlement. */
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

/**
 * Records a run's republish outcome: why it wasn't published, or `null` once
 * it was published or found unchanged, which clears that key's refusal.
 */
export function recordRunRepublishOutcome(
  activityId: string,
  executionId: string | undefined,
  notPublished: string | null,
): void {
  const key = refusalKey(activityId, executionId);
  open.delete(key);
  if (notPublished === null) {
    // A resumed or retried execution that publishes is no longer refused.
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

/**
 * The refusal standing for a run when its workflow ends, read without
 * removing it. A chat turn's refusal counts for a run of its automation
 * that started before it.
 */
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

/**
 * A run's end is saved: its refusal stops counting for any other run, and
 * stays readable by execution for a watcher that fires after settlement.
 */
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

/**
 * Why an automation-started execution's artifact wasn't updated, when a
 * refusal stands for it or its run settled with one; for watchers that
 * report the run's outcome from the execution.
 */
export function executionNotPublished(executionId: string): string | undefined {
  return open.get(executionKey(executionId))?.error ?? settled.get(executionId);
}
