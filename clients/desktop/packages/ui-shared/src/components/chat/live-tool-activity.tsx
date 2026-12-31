import type { JSX, ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { getToolDisplayInfo, type ToolDisplayScope } from './tool-display';
import {
  NO_TOOL_APPROVAL_WAIT,
  type ToolApprovalCall,
  type ToolApprovalWait,
} from './tool-approval-wait';

export interface ChatToolStepLive {
  readonly label: ReactNode;
  readonly icon: ReactNode;
  readonly waiting?: boolean;
  readonly id?: string;
  readonly thinking?: boolean;
}

const LIVE_THINKING_ID = 'thinking';

export function liveThinkingActivity(label: ReactNode = 'Thinking'): {
  readonly label: ReactNode;
  readonly icon: null;
  readonly id: string;
  readonly thinking: true;
} {
  return { label, icon: null, id: LIVE_THINKING_ID, thinking: true };
}

export interface PendingToolCall extends ToolApprovalCall {
  readonly input: string;
}

export function waitingToolCallActivity<T>(
  steps: readonly T[],
  approvalWait: ToolApprovalWait,
  pendingCall: (step: T) => PendingToolCall | undefined,
  childSteps: (step: T) => readonly T[] | undefined,
  scope?: ToolDisplayScope,
): ChatToolStepLive | undefined {
  if (approvalWait === NO_TOOL_APPROVAL_WAIT) return undefined;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const call = pendingCall(steps[index]);
    if (call && approvalWait.isCallWaiting(call)) {
      return liveToolCallActivity(call, approvalWait, scope);
    }
    const children = childSteps(steps[index]);
    if (children?.length) {
      const waiting = waitingToolCallActivity(
        children,
        approvalWait,
        pendingCall,
        childSteps,
        scope,
      );
      if (waiting) return waiting;
    }
  }
  return undefined;
}

export function liveToolCallActivity(
  call: PendingToolCall,
  approvalWait: ToolApprovalWait,
  scope?: ToolDisplayScope,
): ChatToolStepLive {
  const info = getToolDisplayInfo(call.toolName, call.input, scope);
  const label: JSX.Element = (
    <span className={REPLAY_BLOCK_CLASS}>{info.label}</span>
  );
  const id = call.toolUseId === undefined ? {} : { id: call.toolUseId };
  return approvalWait.isCallWaiting(call)
    ? { label, icon: info.icon, waiting: true, ...id }
    : { label, icon: info.icon, ...id };
}
