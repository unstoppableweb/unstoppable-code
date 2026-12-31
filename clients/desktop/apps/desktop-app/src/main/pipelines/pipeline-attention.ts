import type {
  ExecutionEvent,
  PipelineStatusReason,
} from '@canopy/execution-engine/types/pipeline';
import { getAttentionTracker } from '../services/attention-tracker';

export function pipelineAttentionChatId(executionId: string): string {
  return `pipeline:${executionId}`;
}

function checkpointDetail(
  event: ExecutionEvent,
  reason: PipelineStatusReason,
): string {
  const checkpoint = event.state.pending_pauses?.find(
    (candidate) =>
      candidate.job_id === reason.source.job_id &&
      candidate.step_id === reason.source.step_id,
  );
  return (
    checkpoint?.request?.title ??
    checkpoint?.request?.message ??
    reason.diagnostic_message ??
    `${reason.source.job_id} / ${reason.source.step_id}`
  );
}

function usageLimitDetail(reason: PipelineStatusReason): string | undefined {
  if (!reason.resets_at) return undefined;
  const reset = new Date(reason.resets_at);
  if (!Number.isFinite(reset.getTime())) return undefined;
  return `resets ${reset.toLocaleString([], {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  })}`;
}

export function syncPipelineAttention(event: ExecutionEvent): void {
  const projectId = event.state.project_id;
  const worktreeId = event.state.worktree_id;
  if (!projectId || !worktreeId) return;

  const statusReasons = event.state.status_reasons ?? [];
  const input = statusReasons.find(
    (candidate) =>
      candidate.kind === 'input_required' || candidate.kind === 'action_paused',
  );
  const authentication = statusReasons.find(
    (candidate) => candidate.kind === 'provider_authentication_required',
  );
  const usageLimit = statusReasons.find(
    (candidate) => candidate.kind === 'provider_usage_limit',
  );
  const chatId = pipelineAttentionChatId(event.state.id);
  const sourceId = 'pipeline-status';
  const tracker = getAttentionTracker();

  if (input) {
    tracker.mark({
      projectId,
      worktreeId,
      chatId,
      sourceId,
      state: 'needs_input',
      reason: 'pipeline_input',
      detail: checkpointDetail(event, input),
    });
    return;
  }
  if (authentication) {
    tracker.mark({
      projectId,
      worktreeId,
      chatId,
      sourceId,
      state: 'blocked',
      reason: 'auth_required',
    });
    return;
  }
  if (usageLimit) {
    const detail = usageLimitDetail(usageLimit);
    tracker.mark({
      projectId,
      worktreeId,
      chatId,
      sourceId,
      state: 'blocked',
      reason: 'usage_limit',
      ...(detail ? { detail } : {}),
    });
    return;
  }

  tracker.clear(projectId, worktreeId, chatId);
}
