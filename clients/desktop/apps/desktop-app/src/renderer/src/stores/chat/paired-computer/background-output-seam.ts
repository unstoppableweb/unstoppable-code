import type { ActivityReadTaskOutputResponse } from '@canopy/desktop-shared/types';

/**
 * A paired task's background output (CAN-8752) passes from the paired
 * backend to Activity's output dialog through this seam, as its workflow
 * runs do: read on that computer by the chat's ids and the task's id, never
 * by a path.
 */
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

/**
 * The output under the first of `taskIds` that computer has, as the dialog
 * reads it. When none is found, including output that computer withholds
 * (a forgotten chat's), it answers unavailable, so the dialog drops what it
 * showed. It rejects when there's no source or a read fails.
 */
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

/** The dialog reads again whenever a row learns another of its ids. */
export function pairedOutputGeneration(ids: {
  readonly taskId?: string;
  readonly outputTaskId?: string;
}): string {
  return JSON.stringify([ids.taskId ?? null, ids.outputTaskId ?? null]);
}
