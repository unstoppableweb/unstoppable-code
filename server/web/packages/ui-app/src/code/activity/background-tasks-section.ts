import type { ReactNode } from 'react';
import type { BackgroundTaskStopRequest } from '@canopy/app-core';
import type {
  BackgroundTask,
  BackgroundTaskStatus,
} from '@canopy/protocol/background-tasks';
import type { CollapsedIconColor } from '@canopy/ui-shared/components';
import { isTerminalBackgroundProcessStatus } from '@canopy/ui-shared/lib';

export interface BackgroundTaskDetail {
  readonly providerTaskId?: string;
  readonly toolName?: string;
  readonly command?: string;
  readonly prompt?: string;
  readonly runId?: string;
  readonly outputLocationLabel?: string | null;
  readonly outputSource?: string;
  readonly outputGeneration?: string;
  readonly outputStreamKey?: string;
}

export interface BackgroundTaskFullOutput {
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly unavailable?: boolean;
}

export interface BackgroundWorkflowAgentProgress {
  readonly id: string;
  readonly label: string;
  readonly state: 'queued' | 'running' | 'done' | 'failed';
  readonly activity: string | null;
}

export interface BackgroundWorkflowProgress {
  readonly phaseTitle: string | null;
  readonly phaseIndex: number | null;
  readonly phaseCount: number;
  readonly agents: readonly BackgroundWorkflowAgentProgress[];
}

export interface BackgroundTaskHostActions {
  readonly stopTarget?: (
    task: BackgroundTask,
  ) => BackgroundTaskStopRequest | null;
  readonly onStopError?: (error: unknown) => void;
  readonly onSelectedTaskChange?: (task: BackgroundTask | null) => void;
  readonly getDetail?: (task: BackgroundTask) => BackgroundTaskDetail | null;
  readonly readFullOutput?: (
    outputSource: string,
  ) => Promise<BackgroundTaskFullOutput>;
  readonly subscribeOutput?: (
    streamKey: string,
    onLines: (lines: readonly string[]) => void,
  ) => () => void;
  readonly renderOutputUnavailable?: (task: BackgroundTask) => ReactNode;
  readonly renderWorkflowRun?: (task: BackgroundTask) => ReactNode;
  readonly subscribeWorkflowProgress?: (
    task: BackgroundTask,
    onProgress: (progress: BackgroundWorkflowProgress) => void,
  ) => () => void;
}

export interface BackgroundTasksSectionHostModel {
  readonly tasks: readonly BackgroundTask[];
  readonly actions?: BackgroundTaskHostActions;
  readonly supplementaryContent?: ReactNode;
}

export interface BackgroundTasksHeaderChrome {
  readonly subtitle: string;
  readonly collapsedIconColor: CollapsedIconColor;
}

export function backgroundTasksHeaderChrome(
  tasks: readonly { readonly status: BackgroundTaskStatus }[],
): BackgroundTasksHeaderChrome {
  const activeCount = tasks.filter(
    (task) => !isTerminalBackgroundProcessStatus(task.status),
  ).length;
  const stoppedCount = tasks.length - activeCount;
  return {
    subtitle:
      tasks.length === 0
        ? 'No agent background activity'
        : `${activeCount} active${stoppedCount > 0 ? `, ${stoppedCount} stopped` : ''}`,
    collapsedIconColor:
      activeCount > 0 ? 'amber' : stoppedCount > 0 ? 'blue' : 'muted',
  };
}
