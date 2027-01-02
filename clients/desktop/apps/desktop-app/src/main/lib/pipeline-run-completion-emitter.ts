import type { PipelineRunUsageEvent } from '@canopy/execution-engine/types/observability';

export interface PipelineRunCompletionEvent {
  projectId: string;
  worktreeId: string;
  event: PipelineRunUsageEvent;
}

export type PipelineRunCompletionListener = (
  event: PipelineRunCompletionEvent,
) => void;

const listeners = new Set<PipelineRunCompletionListener>();

export function addPipelineRunCompletionListener(
  fn: PipelineRunCompletionListener,
): void {
  listeners.add(fn);
}

export function removePipelineRunCompletionListener(
  fn: PipelineRunCompletionListener,
): void {
  listeners.delete(fn);
}

export function emitPipelineRunCompletion(
  event: PipelineRunCompletionEvent,
): void {
  listeners.forEach((listener) => {
    try {
      listener(event);
    } catch {}
  });
}
