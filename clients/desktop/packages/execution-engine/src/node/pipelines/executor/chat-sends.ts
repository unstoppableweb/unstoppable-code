import type {
  ExecutionState,
  PipelineChatSendRecord,
} from '@canopy/execution-engine/types/pipeline';

export function listExecutionChatSends(
  state: ExecutionState,
): PipelineChatSendRecord[] {
  const found: { record: PipelineChatSendRecord; completedAt?: string }[] = [];
  for (const job of Object.values(state.jobs)) {
    for (const step of Object.values(job.steps)) {
      if (step.chat_send !== undefined) {
        found.push({
          record: step.chat_send,
          ...(step.completed_at !== undefined
            ? { completedAt: step.completed_at }
            : {}),
        });
      }
    }
  }
  let previous = Number.NEGATIVE_INFINITY;
  const keyed = found.map((entry, index) => {
    const parsed =
      entry.completedAt !== undefined ? Date.parse(entry.completedAt) : NaN;
    const time = Number.isNaN(parsed) ? previous : parsed;
    previous = time;
    return { record: entry.record, index, time };
  });
  keyed.sort((a, b) => a.time - b.time || a.index - b.index);
  return keyed.map((entry) => entry.record);
}
