'use client';

import { useCallback } from 'react';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import type { SubagentNode } from '@canopy/agent-transcript';
import type { SubagentNativeInterruptResult } from '@canopy/ui-app/subagents';
import { requestBackgroundTaskStop, useCanopyClient } from '@canopy/app-state';
import { agentPartTaskStoppable } from '@canopy/ui-app';

const ALREADY_FINISHED = 'The subagent already finished.';
const NOT_STOPPABLE = "This subagent can't be interrupted.";

export interface RemoteControlSubagentNativeInterruptInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly rootChatId: string | undefined;
  readonly node: Pick<SubagentNode, 'kind'> | undefined;
  readonly nativePart: RemoteControlChatPart | undefined;
}

export function agentPartStopTaskId(
  part: RemoteControlChatPart | undefined,
): string | null {
  if (part?.kind !== 'agent') return null;
  const data: unknown = part.data;
  if (typeof data !== 'object' || data === null) return null;
  const fields = {
    taskId: 'taskId' in data ? data.taskId : undefined,
    taskStatus: 'taskStatus' in data ? data.taskStatus : undefined,
    taskStoppable: 'taskStoppable' in data ? data.taskStoppable : undefined,
  };
  return agentPartTaskStoppable(fields) ? fields.taskId : null;
}

export function useRemoteControlSubagentNativeInterrupt({
  projectId,
  worktreeId,
  rootChatId,
  node,
  nativePart,
}: RemoteControlSubagentNativeInterruptInput):
  | (() => Promise<SubagentNativeInterruptResult>)
  | undefined {
  const client = useCanopyClient();
  const taskId =
    node?.kind === 'claude-native' ? agentPartStopTaskId(nativePart) : null;
  const interrupt =
    useCallback(async (): Promise<SubagentNativeInterruptResult> => {
      if (rootChatId === undefined || taskId === null)
        return { ok: false, code: 'unsupported', error: NOT_STOPPABLE };
      try {
        const outcome = await requestBackgroundTaskStop(client, {
          projectId,
          worktreeId,
          chatId: rootChatId,
          taskId,
        });
        return outcome === 'stopped'
          ? { ok: true }
          : { ok: false, code: 'not_running', error: ALREADY_FINISHED };
      } catch (error: unknown) {
        return {
          ok: false,
          code: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }, [client, projectId, rootChatId, taskId, worktreeId]);
  return rootChatId === undefined || taskId === null ? undefined : interrupt;
}
