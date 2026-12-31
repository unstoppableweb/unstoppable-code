'use client';

import { useCallback, useState } from 'react';
import type { ChatWorkflowRunScope } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  useWorkflowRunPoll,
  type WorkflowRunReader,
} from './use-workflow-run-poll';
import type { WorkflowRunCardState } from './workflow-run-types';

/** Thrown out of a read so the poll tries again later. */
const READ_FAILED = new Error('workflow run read failed');

/**
 * A chat's workflow run through `CanopyClient.workflowRuns` (CAN-9286), by
 * the chat's ids and the run id from its launch receipt, polled while it
 * runs. `unsupported` once the host has no such port, or the computer doesn't
 * serve the read: the caller shows the step's plain tool row then, and the
 * poll stops.
 */
export function useChatWorkflowRun(
  scope: ChatWorkflowRunScope | undefined,
  runId: string | undefined,
): {
  run: WorkflowRunCardState | null;
  loading: boolean;
  unsupported: boolean;
} {
  const port = useOptionalCanopyClient()?.workflowRuns;
  const workspaceId = scope?.workspaceId;
  const worktreeId = scope?.worktreeId;
  const chatId = scope?.chatId;
  const key =
    workspaceId && worktreeId && chatId && runId
      ? `${workspaceId}\0${worktreeId}\0${chatId}\0${runId}`
      : null;
  // The key the computer refused, so a refusal ends that run's poll only.
  const [unsupportedKey, setUnsupportedKey] = useState<string | null>(null);
  const unsupported =
    port === undefined ||
    (workspaceId !== undefined &&
      worktreeId !== undefined &&
      chatId !== undefined &&
      !port.supports({ workspaceId, worktreeId, chatId })) ||
    (key !== null && unsupportedKey === key);
  const createReader =
    useCallback((): WorkflowRunReader<WorkflowRunCardState> | null => {
      if (!port || !workspaceId || !worktreeId || !chatId || !runId)
        return null;
      const readScope = { workspaceId, worktreeId, chatId };
      const readKey = `${workspaceId}\0${worktreeId}\0${chatId}\0${runId}`;
      return {
        read: async (): Promise<WorkflowRunCardState | null> => {
          const result = await port.read(readScope, runId);
          if (result.kind === 'run') return result.run;
          if (result.kind === 'unsupported') setUnsupportedKey(readKey);
          throw READ_FAILED;
        },
        // A read can fail while the computer's session resumes; try again.
        retryOnError: true,
      };
    }, [port, workspaceId, worktreeId, chatId, runId]);
  const { run, loading } = useWorkflowRunPoll(
    unsupported ? null : key,
    createReader,
    false,
  );
  return { run, loading: !unsupported && loading, unsupported };
}
