import { agentActionUuid } from '../host-context';

/**
 * One notification of a watcher arm is delivered once, so one request id
 * covers every delivery attempt of it: a retry after an uncertain outcome
 * replays rather than duplicates. A re-armed watcher is a new generation
 * with its own id, so Core takes its notification as a new turn. So does
 * each notification that left the watcher armed (a run's pauses):
 * `deliveryCount` counts them, across arms, and the next one names it.
 */
export function watcherDeliveryRequestId(
  watcherId: string,
  armGeneration: number,
  deliveryCount = 0,
): string {
  const delivery = deliveryCount === 0 ? '' : `:${String(deliveryCount)}`;
  return agentActionUuid(
    `watcher:${watcherId}:${String(armGeneration)}:fired${delivery}`,
  );
}
