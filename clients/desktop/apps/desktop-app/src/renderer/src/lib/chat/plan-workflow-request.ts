export interface PlanWorkflowRequestTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export const PLAN_WORKFLOW_REQUEST_TTL_MS = 10_000;

const requestedAt = new Map<string, number>();
const listeners = new Set<() => void>();

function keyOf(target: PlanWorkflowRequestTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

export function requestPlanWorkflow(
  target: PlanWorkflowRequestTarget,
  now: number = Date.now(),
): void {
  requestedAt.set(keyOf(target), now);
  for (const listener of Array.from(listeners)) listener();
}

export function takePlanWorkflowRequest(
  target: PlanWorkflowRequestTarget,
  now: number = Date.now(),
): boolean {
  const key = keyOf(target);
  const at = requestedAt.get(key);
  if (at === undefined) return false;
  requestedAt.delete(key);
  return now - at <= PLAN_WORKFLOW_REQUEST_TTL_MS;
}

export function cancelPlanWorkflowRequest(
  target: PlanWorkflowRequestTarget,
): void {
  requestedAt.delete(keyOf(target));
}

export function subscribePlanWorkflowRequests(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
