'use client';

import { useCallback, useState } from 'react';
import type { ChatWorkflowRunScope } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  useWorkflowRunPoll,
  type WorkflowRunReader,
} from './use-workflow-run-poll';
import type { WorkflowRunCardState } from './workflow-run-types';

const READ_FAILED = new Error('workflow run read failed');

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
