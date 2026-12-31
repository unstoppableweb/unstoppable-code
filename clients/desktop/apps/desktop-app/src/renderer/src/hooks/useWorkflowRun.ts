import { useCallback } from 'react';
import type { WorkflowRunState } from '@canopy/desktop-shared/types';
import {
  useWorkflowRunPoll,
  type WorkflowRunReader,
} from '@canopy/ui-app/workflow-run';
import { pairedWorkflowRunSource } from '@/stores/chat/paired-computer/workflow-run-seam';

/**
 * Load a workflow run-state JSON via IPC and poll while it is non-terminal.
 * Returns the latest `WorkflowRunState` plus a first-load `loading` flag.
 */
export function useWorkflowRun(
  transcriptDir: string | undefined,
  runId: string | undefined,
  /** Hint from the background process: stop polling once Canopy marks it done. */
  processStatusTerminal: boolean,
  /** A paired chat's run is read on its computer, by ids (CAN-8572). */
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
        // A paired read can fail while its session resumes; try again.
        return source
          ? { read: () => source(pairedChat, runId), retryOnError: true }
          : null;
      }
      return transcriptDir
        ? {
            read: () =>
              window.api.activity.readWorkflowRun({ transcriptDir, runId }),
            // Local reads route through core-daemon, which can restart transiently.
            retryOnError: true,
          }
        : null;
    }, [transcriptDir, runId, pairedChat]);
  return useWorkflowRunPoll(identity, createReader, processStatusTerminal);
}
