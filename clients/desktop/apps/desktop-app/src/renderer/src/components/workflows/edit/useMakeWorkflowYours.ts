import { useCallback, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PipelineSavedContentFacts } from '@canopy/protocol/pipelines';

export const AGENT_TAKEOVER_UNREADABLE =
  "Its saved version can't be checked right now. Reopen it to try again.";

export interface MakeWorkflowYoursInput {
  readonly workflowId: string | undefined;
  readonly saved: PipelineSavedContentFacts | undefined;
  readonly offered: boolean;
  readonly endsGrant: boolean;
  readonly refresh: () => Promise<unknown>;
}

export interface MakeWorkflowYours {
  readonly makeYours: () => Promise<string | null>;
  readonly notice: string | null;
  readonly dismiss: () => void;
}

export function useMakeWorkflowYours({
  workflowId,
  saved,
  offered,
  endsGrant,
  refresh,
}: MakeWorkflowYoursInput): MakeWorkflowYours {
  const [result, setResult] = useState<{
    workflowId: string;
    text: string;
    refused: boolean;
  } | null>(null);
  const makeYours = useCallback(async (): Promise<string | null> => {
    if (workflowId === undefined || saved === undefined)
      return AGENT_TAKEOVER_UNREADABLE;
    setResult(null);
    const refuse = (text: string): string => {
      setResult({ workflowId, text, refused: true });
      return text;
    };
    try {
      const answer = await window.pipelines.approveForSchedules({
        pipelineId: workflowId,
        revision: saved.revision,
        contentDigest: saved.contentDigest,
        packageDigest: saved.packageDigest,
        takeOverSchedules: true,
        ...(endsGrant ? { releaseAgentGrant: true } : {}),
      });
      if (!answer.success)
        return refuse(answer.error ?? "This workflow couldn't be made yours.");
      if (answer.schedulesKept !== undefined)
        setResult({ workflowId, text: answer.schedulesKept, refused: false });
      return null;
    } catch (error) {
      reportClientAppError(error);
      return refuse(error instanceof Error ? error.message : String(error));
    } finally {
      await refresh();
    }
  }, [endsGrant, refresh, saved, workflowId]);
  const dismiss = useCallback((): void => setResult(null), []);
  const shown =
    result !== null &&
    result.workflowId === workflowId &&
    !(result.refused && offered);
  return { makeYours, notice: shown ? result.text : null, dismiss };
}
