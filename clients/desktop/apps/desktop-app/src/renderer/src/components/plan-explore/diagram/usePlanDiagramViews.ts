import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PlanDataModelDiffDiagram } from './PlanDataModelDiffDiagramView';
import type { PlanLogicDiffDiagram } from './PlanLogicDiffDiagramView';
import type { PlanSequenceDiagram } from './PlanSequenceDiagramView';

export interface PlanDiagramViews {
  PlanSequenceDiagram: typeof PlanSequenceDiagram;
  PlanLogicDiffDiagram: typeof PlanLogicDiffDiagram;
  PlanDataModelDiffDiagram: typeof PlanDataModelDiffDiagram;
}

let loadedViews: PlanDiagramViews | null = null;
let pendingLoad: Promise<void> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function getSnapshot(): PlanDiagramViews | null {
  return loadedViews;
}

function loadPlanDiagramViews(): Promise<void> {
  pendingLoad ??= Promise.all([
    import('./PlanSequenceDiagramView'),
    import('./PlanLogicDiffDiagramView'),
    import('./PlanDataModelDiffDiagramView'),
  ]).then(
    ([sequence, logicDiff, dataModel]) => {
      loadedViews = {
        PlanSequenceDiagram: sequence.PlanSequenceDiagram,
        PlanLogicDiffDiagram: logicDiff.PlanLogicDiffDiagram,
        PlanDataModelDiffDiagram: dataModel.PlanDataModelDiffDiagram,
      };
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
    (error: unknown) => {
      pendingLoad = null;
      throw error;
    },
  );
  return pendingLoad;
}

export function usePlanDiagramViews(): PlanDiagramViews | null {
  const views = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [loadError, setLoadError] = useState<Error | null>(null);

  useEffect(() => {
    if (views) {
      return undefined;
    }
    let mounted = true;
    loadPlanDiagramViews().catch((error: unknown) => {
      if (mounted) {
        setLoadError(error instanceof Error ? error : new Error(String(error)));
      }
    });
    return (): void => {
      mounted = false;
    };
  }, [views]);

  if (loadError) {
    throw loadError;
  }
  return views;
}
