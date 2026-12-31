import 'server-only';
import { z } from 'zod';
import {
  WorkerPipelineExecutionEventsItemSchema,
  type WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';
import { reportedView } from './cloud-run-projection';
import type { CloudRunEventLog } from './cloud-runner-events';
import type { WebCoreExecutionEventInput } from './run-records';

export type CloudRunAttention =
  | 'needs_input'
  | 'blocked'
  | 'run_failed'
  | 'run_completed';

export type CloudRunBlockedReason = 'sign_in' | 'usage_limit' | 'attention';

export type CloudRunNotice =
  | {
      readonly kind: 'transition';
      readonly attention: CloudRunAttention;
      readonly execution: WorkerPipelineExecution;
      readonly sourceEventId: string;
    }
  | {
      readonly kind: 'step';
      readonly stepId: string;
      readonly title: string;
      readonly body: string;
      readonly sourceEventId: string;
    };

const INPUT_REASONS: ReadonlySet<string> = new Set([
  'input_required',
  'action_paused',
]);
const SIGN_IN_REASONS: ReadonlySet<string> = new Set([
  'provider_sign_in',
  'provider_authentication_required',
]);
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

export interface CloudRunNotifier {
  attention(executionId: string): Promise<CloudRunAttention | null>;
  deliver(executionId: string, notice: CloudRunNotice): Promise<void>;
}

export interface CloudRunNoticeTracker {
  readonly log: CloudRunEventLog;
  settled(): Promise<void>;
}

export function trackCloudRunNotices(
  executionId: string,
  log: CloudRunEventLog,
  notifier: CloudRunNotifier,
): CloudRunNoticeTracker {
  let attention: CloudRunAttention | null | undefined;
  let read = false;
  let delivering: Promise<void> = Promise.resolve();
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
