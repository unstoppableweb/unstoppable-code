import { DeferredToolOutput } from '@canopy/ui-app';
import { useServedFullOutputRef } from './use-served-full-output-ref';
import { WorkflowRunCard } from '@canopy/ui-app/workflow-run';
import { useContext, useMemo, type ComponentProps, type JSX } from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';
import {
  usePairedWorkflowAgentTranscriptReads,
  usePairedWorkflowRunReads,
} from '../activity/usePairedActivityReads';
import { pairedWorkflowAgentTranscriptSource } from '@/stores/chat/paired-computer/workflow-run-seam';
import { useWorkflowRun } from '@/hooks/useWorkflowRun';
import {
  WorkflowAgentTranscript,
  type WorkflowRunView,
} from '../activity/WorkflowRunView';
import type { ToolResult } from './types';
import type { ActivityReadWorkflowAgentTranscriptResponse } from '@canopy/desktop-shared/types';

export function WorkflowBlock({
  toolUseId,
  workflowName,
  summary,
  runId,
  transcriptDir,
  result,
  chatId,
  markdownOptions,
}: {
  workflowName: string;
  summary: string;
  runId?: string;
  transcriptDir?: string;
  result?: ToolResult;
  /** The step's identity; a turn summary lands on its row by this id. */
  toolUseId?: string;
  /** The chat the card is in; a paired chat's run is read by its ids. */
  chatId?: string;
  /** The chat's Markdown, whose image and link checks a paired run's result gets. */
  markdownOptions?: ComponentProps<typeof WorkflowRunView>['markdownOptions'];
}): JSX.Element {
  const fullOutputRef = useServedFullOutputRef(result?.fullOutputRef);
  // The chat card has no Canopy process-status signal, so derive terminality
  // from the run-state itself (passed false here; the hook still stops when the
  // run JSON reports a terminal status).
  // A paired chat's run is read on its computer by the chat's ids (CAN-8572),
  // and so are its agents' transcripts where it serves them (CAN-9219).
  const target = useContext(ChatMarkdownFileTargetContext);
  const isPairedScope = target !== null && isPairedComputerId(target.projectId);
  // Only where that computer serves the read; an older one, or one offline,
  // keeps the placeholder rather than a card that never loads.
  const served =
    usePairedWorkflowRunReads(target?.projectId ?? '') === 'served';
  const pairedChat = useMemo(
    () =>
      isPairedScope && served && target !== null && chatId !== undefined
        ? { projectId: target.projectId, worktreeId: target.worktreeId, chatId }
        : undefined,
    [isPairedScope, served, target, chatId],
  );
  const { run, loading } = useWorkflowRun(
    isPairedScope ? undefined : transcriptDir,
    isPairedScope && pairedChat === undefined ? undefined : runId,
    false,
    pairedChat,
  );

  // A paired card without its chat's ids can't read its run, so it isn't
  // shown as running.
  const launched =
    Boolean(runId) && (!isPairedScope || pairedChat !== undefined);
  const agentTranscriptDir = isPairedScope ? undefined : transcriptDir;
  // A paired chat's agents are read on its computer by the chat's ids, where
  // it serves them (CAN-9219); otherwise their links stay inert.
  const agentsServed =
    usePairedWorkflowAgentTranscriptReads(target?.projectId ?? '') === 'served';
  const readAgentTranscript = useMemo(() => {
    const read = pairedWorkflowAgentTranscriptSource();
    if (!pairedChat || !agentsServed || !runId || !read) return undefined;
    return (
      agentId: string,
    ): Promise<ActivityReadWorkflowAgentTranscriptResponse> =>
      read(pairedChat, runId, agentId);
  }, [pairedChat, agentsServed, runId]);

  return (
    <WorkflowRunCard
      workflowName={workflowName}
      summary={summary}
      toolUseId={toolUseId}
      launched={launched}
      detailsElsewhere={isPairedScope && pairedChat === undefined}
      run={run}
      loading={loading}
      markdownOptions={isPairedScope ? markdownOptions : undefined}
      renderAgentTranscript={(agentId, resultPreview) => (
        <WorkflowAgentTranscript
          agentId={agentId}
          transcriptDir={agentTranscriptDir}
          resultPreview={resultPreview}
          readAgentTranscript={readAgentTranscript}
        />
      )}
      footer={
        fullOutputRef &&
        result?.messageId &&
        result.toolUseId && (
          // The run view above owns the visible output; the viewer only adds the
          // full-output control, so it gets an empty preview.
          <div data-testid="chat-deferred-output-host">
            <DeferredToolOutput
              identity={{
                kind: 'reference',
                reference: fullOutputRef,
                messageId: result.messageId,
                toolUseId: result.toolUseId,
              }}
              preview=""
              isError={result.isError}
            />
          </div>
        )
      }
    />
  );
}
