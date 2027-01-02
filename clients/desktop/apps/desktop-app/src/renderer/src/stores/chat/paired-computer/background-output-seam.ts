import type { ActivityReadTaskOutputResponse } from '@canopy/desktop-shared/types';

export type PairedBackgroundOutputSource = (
  chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  taskId: string,
) => Promise<ActivityReadTaskOutputResponse>;

let source: PairedBackgroundOutputSource | null = null;

export function setPairedBackgroundOutputSource(
  next: PairedBackgroundOutputSource | null,
): void {
  source = next;
}

export async function readPairedBackgroundOutput(
  chat: Parameters<PairedBackgroundOutputSource>[0],
  taskIds: readonly (string | undefined)[],
): Promise<{ lines: string[]; truncated: boolean; unavailable?: true }> {
  const read = source;
  if (!read) throw new Error('Background output unavailable');
  for (const taskId of new Set(taskIds)) {
    if (!taskId) continue;
    const reply = await read(chat, taskId);
    if (reply.status === 'ok')
      return { lines: reply.lines, truncated: reply.truncated };
  }
  return { lines: [], truncated: false, unavailable: true };
}

export function pairedOutputGeneration(ids: {
  readonly taskId?: string;
  readonly outputTaskId?: string;
}): string {
  return JSON.stringify([ids.taskId ?? null, ids.outputTaskId ?? null]);
}
