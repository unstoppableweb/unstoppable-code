// ---------------------------------------------------------------------------
// Tells a cloud run's person when it needs them or ends (CAN-6355, plan CP-40).
//
// The events ingest (`cloud-runner-events.ts`) records what the runner
// reports. Each append that records a lifecycle item moving the run into
// needing input, blocked, failed or completed is a transition, and each
// recorded `notification` item (a `builtin/notify` step) is a notice of its
// own. Only what an append newly records counts: a replayed item the log
// already holds is never a transition again, so a retry never notifies twice.
// An append that threw may have committed with its reply lost, so its items
// still count when the replay finds them recorded. The push log's dedupe key,
// named by the item that made the transition, keeps that to one push.
//
// Delivery reuses the account's run notifications (`lib/push`): the same
// push policy, cooldown and hourly ceiling as a chat's, then an email for a
// run that waits on its person or failed, once the push policy admitted it.
// Both link to the run on the web Workflows page (CAN-6341).
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import {
  WorkerPipelineExecutionEventsItemSchema,
  type WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';
import { reportedView } from './cloud-run-projection';
import type { CloudRunEventLog } from './cloud-runner-events';
import type { WebCoreExecutionEventInput } from './run-records';

/** What a run's report asks of its person; null when it asks nothing. */
export type CloudRunAttention =
  | 'needs_input'
  | 'blocked'
  | 'run_failed'
  | 'run_completed';

/** Why a blocked run stopped, as its notice names it. */
export type CloudRunBlockedReason = 'sign_in' | 'usage_limit' | 'attention';

export type CloudRunNotice =
  | {
      readonly kind: 'transition';
      readonly attention: CloudRunAttention;
      readonly execution: WorkerPipelineExecution;
      /** The recorded item that made the transition. */
      readonly sourceEventId: string;
    }
  | {
      readonly kind: 'step';
      readonly stepId: string;
      readonly title: string;
      readonly body: string;
      readonly sourceEventId: string;
    };

/** Reasons a person answers: a step's input or an action that paused. */
const INPUT_REASONS: ReadonlySet<string> = new Set([
  'input_required',
  'action_paused',
]);
const SIGN_IN_REASONS: ReadonlySet<string> = new Set([
  'provider_sign_in',
  'provider_authentication_required',
]);
/**
 * Reasons only a person clears. A checkpoint for a rollover or a shutdown
 * (`host_rollover`, `app_shutdown`) resumes without them, so it notifies no
 * one.
 */
const BLOCKED_REASONS: ReadonlySet<string> = new Set([
  ...SIGN_IN_REASONS,
  'provider_usage_limit',
  'provider_temporarily_unavailable',
  'owner_lost',
  'core_lost',
]);

export function cloudRunAttentionOf(
  execution: WorkerPipelineExecution,
): CloudRunAttention | null {
  switch (execution.status) {
    case 'success':
      return 'run_completed';
    case 'failure':
      return 'run_failed';
    case 'paused': {
      const reasons = execution.statusReasonKinds ?? [];
      if (
        reasons.some((reason) => INPUT_REASONS.has(reason)) ||
        (reasons.length === 0 && execution.pendingPauseCount > 0)
      )
        return 'needs_input';
      return reasons.some((reason) => BLOCKED_REASONS.has(reason))
        ? 'blocked'
        : null;
    }
    default:
      return null;
  }
}

export function cloudRunBlockedReasonOf(
  execution: WorkerPipelineExecution,
): CloudRunBlockedReason {
  const reasons = execution.statusReasonKinds ?? [];
  if (reasons.some((reason) => SIGN_IN_REASONS.has(reason))) return 'sign_in';
  if (reasons.includes('provider_usage_limit')) return 'usage_limit';
  return 'attention';
}

const RecordedItemSchema = z.object({
  item: WorkerPipelineExecutionEventsItemSchema,
});

/**
 * The notices `events`, recorded in order after a report that asked
 * `previous`, carry; and what the last of them asks. A `null` previous means
 * the run asked nothing; `undefined` that it is unknown, when the first
 * report only says where the run stands.
 */
export function cloudRunNoticesOf(
  previous: CloudRunAttention | null | undefined,
  events: readonly Pick<
    WebCoreExecutionEventInput,
    'sourceEventId' | 'type' | 'payload'
  >[],
): {
  readonly notices: CloudRunNotice[];
  readonly attention: CloudRunAttention | null | undefined;
} {
  const notices: CloudRunNotice[] = [];
  let attention = previous;
  for (const event of events) {
    if (event.type === 'notification') {
      const item = RecordedItemSchema.safeParse(event.payload).data?.item;
      if (item?.kind === 'notification')
        notices.push({
          kind: 'step',
          stepId: item.stepId,
          title: item.title,
          body: item.body,
          sourceEventId: event.sourceEventId,
        });
      continue;
    }
    const execution = reportedView(event)?.execution;
    if (execution === undefined) continue;
    const next = cloudRunAttentionOf(execution);
    // A run that ended asks nothing more, whatever a late read says.
    if (attention === 'run_completed' || attention === 'run_failed') continue;
    if (next !== null && next !== attention && attention !== undefined)
      notices.push({
        kind: 'transition',
        attention: next,
        execution,
        sourceEventId: event.sourceEventId,
      });
    attention = next;
  }
  return { notices, attention };
}

/** Who is told of a cloud run's transitions, and how. */
export interface CloudRunNotifier {
  /** What the run's newest recorded report asks; null when none asks anything. */
  attention(executionId: string): Promise<CloudRunAttention | null>;
  /** Delivers one notice. Never throws: a notice never fails the ingest. */
  deliver(executionId: string, notice: CloudRunNotice): Promise<void>;
}

export interface CloudRunNoticeTracker {
  /** `log`, telling the notifier what each append newly records. */
  readonly log: CloudRunEventLog;
  /** Settles once every notice found so far was delivered. */
  settled(): Promise<void>;
}

/**
 * Watches one run's appends for notices. The run's standing is read once,
 * before the first append; a read that fails leaves it unknown, so the first
 * report records where the run stands without notifying.
 */
export function trackCloudRunNotices(
  executionId: string,
  log: CloudRunEventLog,
  notifier: CloudRunNotifier,
): CloudRunNoticeTracker {
  let attention: CloudRunAttention | null | undefined;
  let read = false;
  let delivering: Promise<void> = Promise.resolve();
  // Sent to an append that threw: it may have committed with its reply
  // lost, so the retry that finds them recorded still considers them.
  const unconsidered = new Set<string>();
  return {
    log: {
      lastCursor: (fence, sourceRuntime) =>
        log.lastCursor(fence, sourceRuntime),
      async append(fence, sourceRuntime, events) {
        if (!read) {
          read = true;
          attention = await notifier
            .attention(executionId)
            .catch(() => undefined);
        }
        let result: Awaited<ReturnType<CloudRunEventLog['append']>>;
        try {
          result = await log.append(fence, sourceRuntime, events);
        } catch (error) {
          for (const event of events) unconsidered.add(event.sourceEventId);
          throw error;
        }
        const duplicates = new Set(result.duplicates);
        // What the log held already was considered when it was recorded,
        // unless its append threw.
        const found = cloudRunNoticesOf(
          attention,
          events.filter(
            (event) =>
              !duplicates.has(event.sourceEventId) ||
              unconsidered.has(event.sourceEventId),
          ),
        );
        for (const event of events) unconsidered.delete(event.sourceEventId);
        attention = found.attention;
        for (const notice of found.notices)
          delivering = delivering.then(() =>
            notifier.deliver(executionId, notice),
          );
        return result;
      },
    },
    settled: () => delivering,
  };
}
