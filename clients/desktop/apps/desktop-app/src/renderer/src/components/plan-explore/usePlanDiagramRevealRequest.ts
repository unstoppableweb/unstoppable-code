import { useEffect, useState } from 'react';
import type { DiagramNodeRevealRequest } from './PlanVisualizerPanel';
import { usePlanViewStore } from '@/stores/planViewStore';

export function usePlanDiagramRevealRequest(
  viewKey: string,
  shown: boolean,
): DiagramNodeRevealRequest | null {
  const request = usePlanViewStore(
    (state) => state.entries[viewKey]?.diagramReveal ?? null,
  );
  const latestId = request?.requestId ?? 0;
  const [appliedThrough, setAppliedThrough] = useState(latestId);

  useEffect(() => {
    if (!shown) {
      setAppliedThrough(latestId);
    }
  }, [shown, latestId]);

  return shown && request !== null && request.requestId > appliedThrough
    ? request
    : null;
}
