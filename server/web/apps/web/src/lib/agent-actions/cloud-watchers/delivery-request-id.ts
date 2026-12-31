import { agentActionUuid } from '../host-context';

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
