import { useMemo, type JSX, type ReactNode } from 'react';
import type { BackgroundTaskStopRequest } from '@canopy/app-core';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type {
  BackgroundTaskDetail,
  BackgroundTaskHostActions,
} from '@canopy/ui-app';
import type { BackgroundProcess } from '@canopy/desktop-shared/types';
import { useWorkflowRun } from '@/hooks/useWorkflowRun';
import { reportNativeTaskStopFailure } from '../chat/native-task-stop';
import { PairedWorkflowRunView, WorkflowRunView } from './WorkflowRunView';
import {
  usePairedBackgroundOutputReads,
  usePairedWorkflowRunReads,
} from './usePairedActivityReads';
import { PairedOutputUnavailableNotice } from './PairedActivityUpdateNotice';
import { pairedWorkflowRunSource } from '@/stores/chat/paired-computer/workflow-run-seam';
import {
  pairedOutputGeneration,
  readPairedBackgroundOutput,
} from '@/stores/chat/paired-computer/background-output-seam';
import { CHAT_MARKDOWN_OPTIONS } from '../chat/ChatBlockRenderer';
import { isTerminalStatus } from './utils';
import { subscribeWorkflowRunProgress } from './workflow-progress';
import { collectWorkflowLaunches } from '../subagents/workflow-run-launches';
import { useChatStore } from '@/stores/chatStore';

function backgroundProcessDetail(
  process: BackgroundProcess,
  paired: boolean,
  pairedOutputServed: boolean,
): BackgroundTaskDetail {
  return {
    providerTaskId: process.taskId,
    toolName: process.toolName,
    command: process.command,
    prompt: process.prompt,
    runId: process.runId,
    ...(paired
      ? {
          outputLocationLabel: null,
          ...(pairedOutputServed
            ? {
                outputSource: process.id,
                outputGeneration: pairedOutputGeneration(process),
              }
            : {}),
        }
      : {
          outputLocationLabel: process.outputFile,
          outputSource: process.outputFile,
          outputGeneration: process.outputTaskId,
          outputStreamKey: process.outputTaskId ?? process.taskId,
        }),
  };
}

// eslint-disable-next-line react-refresh/only-export-components
function DesktopWorkflowRunBody({
  process,
}: {
  readonly process: BackgroundProcess;
}): JSX.Element {
  const workflow = useWorkflowRun(
    process.transcriptDir,
    process.runId,
    isTerminalStatus(process.status),
  );
  return (
    <WorkflowRunView
      run={workflow.run}
      transcriptDir={process.transcriptDir}
      loading={workflow.loading}
    />
  );
}

function launchRunId(
  launches: ReturnType<typeof collectWorkflowLaunches>,
  process: BackgroundProcess,
): string | undefined {
  const byToolUse = launches.find(
    (launch) => launch.toolUseId === process.toolUseId,
  );
  if (byToolUse?.runId) return byToolUse.runId;
  return process.taskId
    ? launches.find((launch) => launch.taskId === process.taskId)?.runId
    : undefined;
}

export function useBackgroundTaskActions({
  projectId,
  worktreeId,
  processes,
  onSelectedTaskIdChange,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly processes: readonly BackgroundProcess[];
  readonly onSelectedTaskIdChange?: (taskId: string | null) => void;
}): BackgroundTaskHostActions {
  const pairedRunsServed = usePairedWorkflowRunReads(projectId) === 'served';
  const pairedOutputReads = usePairedBackgroundOutputReads(projectId);
  const pairedTabs = useChatStore((state) =>
    isPairedComputerId(projectId)
      ? state.worktreeChats[`${projectId}/${worktreeId}`]?.tabs
      : undefined,
  );
  return useMemo((): BackgroundTaskHostActions => {
    const paired =
      isPairedComputerId(projectId) || isPairedComputerId(worktreeId);
    const findProcess = (
      task: BackgroundTask,
    ): BackgroundProcess | undefined => {
      const process = processes.find((row) => row.id === task.id);
      if (!process || process.runId || !pairedTabs) return process;
      const tab = pairedTabs.find(
        (candidate) => candidate.id === process.chatId,
      );
      const runId =
        tab && tab.kind !== 'file'
          ? launchRunId(collectWorkflowLaunches(tab.messages), process)
          : undefined;
      return runId ? { ...process, runId } : process;
    };
    const baseActions: BackgroundTaskHostActions = {
      onSelectedTaskChange: onSelectedTaskIdChange
        ? (task): void =>
            onSelectedTaskIdChange(
              task ? (findProcess(task)?.taskId ?? null) : null,
            )
        : undefined,
      getDetail: (task): BackgroundTaskDetail | null => {
        const process = findProcess(task);
        return process
          ? backgroundProcessDetail(
              process,
              paired,
              pairedOutputReads === 'served',
            )
          : null;
      },
    };
    if (paired) {
      const pairedActions: BackgroundTaskHostActions = {
        ...baseActions,
        readFullOutput: (outputSource) => {
          const process = processes.find((row) => row.id === outputSource);
          return readPairedBackgroundOutput(
            { projectId, worktreeId, chatId: process?.chatId ?? '' },
            process ? [process.taskId, process.outputTaskId] : [],
          );
        },
        ...(pairedOutputReads === 'update'
          ? {
              renderOutputUnavailable: (): ReactNode => (
                <PairedOutputUnavailableNotice projectId={projectId} />
              ),
            }
          : {}),
      };
      if (!pairedRunsServed) return pairedActions;
      return {
        ...pairedActions,
        renderWorkflowRun: (task): ReactNode => {
          const process = findProcess(task);
          return process?.runId ? (
            <PairedWorkflowRunView
              projectId={projectId}
              worktreeId={worktreeId}
              chatId={process.chatId}
              runId={process.runId}
              processStatusTerminal={isTerminalStatus(process.status)}
              markdownOptions={CHAT_MARKDOWN_OPTIONS}
            />
          ) : null;
        },
        subscribeWorkflowProgress: (task, onProgress): (() => void) => {
          const process = findProcess(task);
          const runId = process?.runId;
          const read = pairedWorkflowRunSource();
          if (!process || !runId || !read) return (): void => {};
          const chat = { projectId, worktreeId, chatId: process.chatId };
          return subscribeWorkflowRunProgress(
            () => read(chat, runId),
            onProgress,
          );
        },
      };
    }
    return {
      ...baseActions,
      stopTarget: (task): BackgroundTaskStopRequest | null => {
        const process = findProcess(task);
        return process?.taskId
          ? {
              projectId,
              worktreeId,
              chatId: process.chatId,
              taskId: process.taskId,
            }
          : null;
      },
      onStopError: (error): void =>
        reportNativeTaskStopFailure({ projectId, worktreeId }, error),
      readFullOutput: async (outputSource) => {
        try {
          return await window.api.activity.readFullOutput({
            outputFile: outputSource,
          });
        } catch (error) {
          const process = processes.find(
            (row) => row.outputFile === outputSource,
          );
          const ids = new Set([process?.taskId, process?.outputTaskId]);
          for (const taskId of ids) {
            if (!process || !taskId) continue;
            const read = await window.api.activity.readTaskOutput({
              projectId,
              worktreeId,
              chatId: process.chatId,
              taskId,
            });
            if (read.status === 'ok')
              return { lines: read.lines, truncated: read.truncated };
          }
          throw error;
        }
      },
      subscribeOutput: (streamKey, onLines) =>
        window.api.activity.onBgProcessOutput((event) => {
          if (event.taskId !== streamKey) return;
          onLines(event.lines);
        }),
      renderWorkflowRun: (task): ReactNode => {
        const process = findProcess(task);
        return process ? <DesktopWorkflowRunBody process={process} /> : null;
      },
      subscribeWorkflowProgress: (task, onProgress): (() => void) => {
        const process = findProcess(task);
        const transcriptDir = process?.transcriptDir;
        const runId = process?.runId;
        return transcriptDir && runId
          ? subscribeWorkflowRunProgress(
              () =>
                window.api.activity.readWorkflowRun({ transcriptDir, runId }),
              onProgress,
            )
          : (): void => {};
      },
    };
  }, [
    onSelectedTaskIdChange,
    pairedOutputReads,
    pairedRunsServed,
    pairedTabs,
    processes,
    projectId,
    worktreeId,
  ]);
}
