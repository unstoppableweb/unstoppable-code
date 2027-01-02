import { useCallback } from 'react';
import type { WorkflowRunState } from '@canopy/desktop-shared/types';
import {
  useWorkflowRunPoll,
  type WorkflowRunReader,
} from '@canopy/ui-app/workflow-run';
import { pairedWorkflowRunSource } from '@/stores/chat/paired-computer/workflow-run-seam';

export function useWorkflowRun(
  transcriptDir: string | undefined,
  runId: string | undefined,
  processStatusTerminal: boolean,
  pairedChat?: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
): { run: WorkflowRunState | null; loading: boolean } {
  const scope = pairedChat
    ? `paired\0${pairedChat.projectId}\0${pairedChat.worktreeId}\0${pairedChat.chatId}`
    : transcriptDir;
  const identity = scope && runId ? `${scope}\0${runId}` : null;
  const createReader =
    useCallback((): WorkflowRunReader<WorkflowRunState> | null => {
      const source = pairedWorkflowRunSource();
      if (!runId) return null;
      if (pairedChat) {
        return source
          ? { read: () => source(pairedChat, runId), retryOnError: true }
          : null;
      }
      return transcriptDir
        ? {
            read: () =>
              window.api.activity.readWorkflowRun({ transcriptDir, runId }),
            retryOnError: true,
          }
        : null;
    }, [transcriptDir, runId, pairedChat]);
  return useWorkflowRunPoll(identity, createReader, processStatusTerminal);
}
