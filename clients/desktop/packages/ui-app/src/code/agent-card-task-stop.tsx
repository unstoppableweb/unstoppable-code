'use client';

import { createContext, useContext, type JSX } from 'react';
import type { BackgroundTaskStopRequest } from '@canopy/app-core';
import { TaskStopAction } from './activity/TaskStopAction';

const AGENT_TASK_STOP_LABEL = 'Stop agent';

export interface AgentCardTaskStopHost {
  readonly stopTarget: (taskId: string) => BackgroundTaskStopRequest | null;
  readonly onStopError?: (error: unknown) => void;
}

export const AgentCardHeaderActionContext =
  createContext<AgentCardTaskStopHost | null>(null);

const LIVE_TASK_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'running',
  'waiting',
]);

export function agentPartTaskStoppable(data: {
  readonly taskId?: unknown;
  readonly taskStatus?: unknown;
  readonly taskStoppable?: unknown;
}): data is { readonly taskId: string } {
  return (
    typeof data.taskId === 'string' &&
    data.taskId !== '' &&
    typeof data.taskStatus === 'string' &&
    LIVE_TASK_STATUSES.has(data.taskStatus) &&
    data.taskStoppable === true
  );
}

export function AgentCardTaskStopAction({
  taskId,
}: {
  readonly taskId: string;
}): JSX.Element | null {
  const host = useContext(AgentCardHeaderActionContext);
  const target = host?.stopTarget(taskId) ?? null;
  if (host === null || target === null) return null;
  return (
    <TaskStopAction
      target={target}
      live
      accessibleLabel={AGENT_TASK_STOP_LABEL}
      dataTestId="agent-task-stop"
      onError={host.onStopError}
    />
  );
}
