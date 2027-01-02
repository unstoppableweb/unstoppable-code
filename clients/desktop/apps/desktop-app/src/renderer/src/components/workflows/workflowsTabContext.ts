import { createContext, useContext, useEffect } from 'react';
import type { WorkflowsTabId } from '@canopy/ui-shared/lib';

export interface WorkflowsTabContextValue {
  readonly tab: WorkflowsTabId;
  readonly keyboardTarget: { current: WorkflowsTabId | null };
}

export const WorkflowsTabContext =
  createContext<WorkflowsTabContextValue | null>(null);

export function useClearWorkflowsKeyboardTarget(active: boolean): void {
  const keyboardTarget = useContext(WorkflowsTabContext)?.keyboardTarget;
  useEffect(() => {
    if (active && keyboardTarget) keyboardTarget.current = null;
  }, [active, keyboardTarget]);
}
