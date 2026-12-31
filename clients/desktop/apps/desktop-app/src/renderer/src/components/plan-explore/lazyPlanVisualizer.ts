import {
  createElement,
  forwardRef,
  lazy,
  useState,
  type LazyExoticComponent,
} from 'react';
import type { DiagramSearchHandle } from '@canopy/ui-app/find';
import type {
  PlanVisualizerPanel,
  PlanVisualizerPanelProps,
} from './PlanVisualizerPanel';

let loadedPanel: typeof PlanVisualizerPanel | null = null;
let loading: Promise<{ default: typeof PlanVisualizerPanel }> | null = null;

function loadPlanVisualizer(): Promise<{
  default: typeof PlanVisualizerPanel;
}> {
  loading ??= import('./PlanVisualizerPanel').then((module) => {
    loadedPanel = module.PlanVisualizerPanel;
    return { default: module.PlanVisualizerPanel };
  });
  return loading;
}

export const LazyPlanVisualizerPanel: LazyExoticComponent<
  typeof PlanVisualizerPanel
> = lazy(loadPlanVisualizer);

export function preloadPlanVisualizer(): Promise<void> {
  return loadPlanVisualizer().then(() => undefined);
}

export const PlanVisualizer = forwardRef<
  DiagramSearchHandle,
  PlanVisualizerPanelProps
>(function PlanVisualizer(props, ref) {
  const [Panel] = useState(() => loadedPanel ?? LazyPlanVisualizerPanel);
  return createElement(Panel, { ...props, ref });
});
