import { createContext, useContext, type JSX, type ReactNode } from 'react';

export const TOOL_APPROVAL_WAITING_LABEL = 'Waiting for approval';

export interface ToolApprovalCall {
  readonly toolUseId?: string;
  readonly toolName: string;
  readonly input?: string;
}

export interface ToolApprovalWait {
  readonly isCallWaiting: (call: ToolApprovalCall) => boolean;
}

export const NO_TOOL_APPROVAL_WAIT: ToolApprovalWait = {
  isCallWaiting: () => false,
};

const ToolApprovalWaitContext = createContext<ToolApprovalWait>(
  NO_TOOL_APPROVAL_WAIT,
);

export function ToolApprovalWaitProvider({
  value,
  children,
}: {
  readonly value: ToolApprovalWait;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ToolApprovalWaitContext.Provider value={value}>
      {children}
    </ToolApprovalWaitContext.Provider>
  );
}

export function useToolApprovalWait(): ToolApprovalWait {
  return useContext(ToolApprovalWaitContext);
}
