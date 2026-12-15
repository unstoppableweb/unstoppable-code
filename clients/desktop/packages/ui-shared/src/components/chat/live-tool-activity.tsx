import type { JSX, ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { getToolDisplayInfo, type ToolDisplayScope } from './tool-display';
import type { ToolApprovalWait } from './tool-approval-wait';

/**
 * What a running turn's closed step line says it does now. `waiting` marks a
 * call held for approval: the line says so without shimmering.
 */
export interface ChatToolStepLive {
  readonly label: ReactNode;
  readonly icon: ReactNode;
  readonly waiting?: boolean;
  /** Activity not already represented by a visible running tool row. */
  readonly showWhenUngrouped?: boolean;
  /**
   * Names the activity (a call's id, or one id for every line that names no
   * call), so the line can tell new words from the same words drawn again and
   * hold each long enough to read (`useHeldLiveActivity`). Without it the
   * line follows every change.
   */
  readonly id?: string;
  /** The line names no call: "Thinking", or a host's working words. */
  readonly thinking?: boolean;
}

/** The `id` of a live line that names no call. */
const LIVE_THINKING_ID = 'thinking';

/** The running turn's "Thinking" line, or a host's words for the same wait. */
export function liveThinkingActivity(label: ReactNode = 'Thinking'): {
  readonly label: ReactNode;
  readonly icon: null;
  readonly id: string;
  readonly thinking: true;
} {
  return { label, icon: null, id: LIVE_THINKING_ID, thinking: true };
}

/**
 * The live line for a call without a result, shared by every host so rows
 * and lines agree on what waits. Paths, commands and task text stay out of
 * session replay.
 */
export function liveToolCallActivity(
  call: {
    readonly toolUseId?: string;
    readonly toolName: string;
    readonly input: string;
  },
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
