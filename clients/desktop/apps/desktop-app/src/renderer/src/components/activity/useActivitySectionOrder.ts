import { useState } from 'react';
import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';

/**
 * The Activity section order a host shows and where a reorder lands. A task
 * on another computer keeps its order in this window only (CAN-7777): this
 * computer's projects have no row for it, and nothing about it is saved here.
 */
export function useActivitySectionOrder(
  projectId: string | null,
  savedOrder: readonly string[],
  save: (projectId: string, order: readonly string[]) => void,
): {
  readonly order: readonly string[];
  readonly onChange: (order: readonly string[]) => void;
} {
  const [pairedOrder, setPairedOrder] = useState<{
    readonly projectId: string;
    readonly order: readonly string[];
  } | null>(null);
  const paired = isPairedComputerTask(projectId);
  const onChange = (next: readonly string[]): void => {
    if (!projectId) return;
    if (paired) setPairedOrder({ projectId, order: next });
    else save(projectId, next);
  };
  const order =
    paired && pairedOrder?.projectId === projectId
      ? pairedOrder.order
      : savedOrder;
  return { order, onChange };
}
