'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const WorkflowsNavContext = createContext(false);

export function WorkflowsNavProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <WorkflowsNavContext.Provider value={enabled}>
      {children}
    </WorkflowsNavContext.Provider>
  );
}

export function useWorkflowsPageNavEnabled(): boolean {
  return useContext(WorkflowsNavContext);
}
