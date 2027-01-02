export const CLOUD_TASK_TIMING_MARKS = {
  click: 'canopy:cloud-task:click',
  rowShown: 'canopy:cloud-task:row-shown',
  composerUsable: 'canopy:cloud-task:composer-usable',
  createSettled: 'canopy:cloud-task:create-settled',
} as const;

type ShownMark = 'rowShown' | 'composerUsable';

const awaiting = new Map<string, Set<ShownMark>>();

function mark(name: string, detail: Record<string, unknown>): void {
  if (typeof globalThis.performance?.mark !== 'function') return;
  performance.mark(name, { detail });
}

export function markCloudTaskClick(taskId: string): void {
  awaiting.set(taskId, new Set<ShownMark>(['rowShown', 'composerUsable']));
  mark(CLOUD_TASK_TIMING_MARKS.click, { taskId });
}

export function markCloudTaskShown(taskId: string, which: ShownMark): void {
  const pending = awaiting.get(taskId);
  if (pending?.delete(which) !== true) return;
  if (pending.size === 0) awaiting.delete(taskId);
  mark(CLOUD_TASK_TIMING_MARKS[which], { taskId });
}

export function markCloudTaskCreateSettled(
  taskId: string,
  created: boolean,
): void {
  mark(CLOUD_TASK_TIMING_MARKS.createSettled, { taskId, created });
}
