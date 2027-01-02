import { useContext, type JSX, type ReactNode } from 'react';
import {
  WORKFLOWS_TAB_PANEL_ID,
  workflowsTabElementId,
} from '@canopy/ui-shared/components';
import { WorkflowsTabContext } from './workflowsTabContext';

export interface WorkflowsTabPanelProps {
  readonly children: ReactNode;
  readonly className?: string;
}

export function WorkflowsTabPanel({
  children,
  className,
}: WorkflowsTabPanelProps): JSX.Element {
  const tab = useContext(WorkflowsTabContext)?.tab ?? 'workflows';
  return (
    <div
      role="tabpanel"
      id={WORKFLOWS_TAB_PANEL_ID}
      aria-labelledby={workflowsTabElementId(tab)}
      className={className}
    >
      {children}
    </div>
  );
}
