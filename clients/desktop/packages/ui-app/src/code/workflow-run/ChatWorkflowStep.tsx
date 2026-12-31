'use client';

import {
  useContext,
  type ComponentPropsWithoutRef,
  type JSX,
  type ReactNode,
} from 'react';
import type { ChatWorkflowRunScope } from '@canopy/app-core';
import {
  TRANSCRIPT_MARKDOWN_OPTIONS,
  useToolApprovalWait,
  type ToolCallResult,
} from '@canopy/ui-shared/components';
import { readWorkflowLaunch } from '@canopy/ui-shared/components/chat';
import {
  markdownOptions,
  type MarkdownOptions,
} from '@canopy/ui-shared/components/Markdown';
import { useTranscriptProseOptions } from '../TranscriptFileLinks';
import { WorkflowAgentTranscriptViewContext } from './agent-transcript-view';
import { useChatWorkflowRun } from './use-chat-workflow-run';
import { WorkflowRunCard } from './WorkflowRunCard';

/** An image in a run's result stays its alt text: nothing it names is fetched. */
function ImageAltText({ alt }: ComponentPropsWithoutRef<'img'>): JSX.Element {
  return <span className="fg-tertiary">{alt ? alt : 'Image'}</span>;
}

/** The run's result in the transcript's prose options, without images. */
function resultOptions(prose: MarkdownOptions | undefined): MarkdownOptions {
  return markdownOptions(
    { img: ImageAltText },
    prose ?? TRANSCRIPT_MARKDOWN_OPTIONS,
  );
}

/**
 * A `Workflow` step in a chat read from another computer (CAN-9286): the
 * shared workflow card, as the desktop shows it, with its run read from that
 * computer by the chat's ids and the run id from the step's launch receipt.
 * The run id is only sent to that computer; the receipt's paths are never
 * read. The step keeps its plain tool row where the computer doesn't serve
 * the read, and for a result with no run, such as a failed launch.
 */
export function ChatWorkflowStep({
  scope,
  toolUseId,
  input,
  result,
  fallback,
}: {
  /** The chat the step is in; without it the step keeps its tool row. */
  scope: ChatWorkflowRunScope | undefined;
  toolUseId: string | undefined;
  input: string;
  result: ToolCallResult | null;
  /** The plain tool row. */
  fallback: ReactNode;
}): ReactNode {
  const proseOptions = useTranscriptProseOptions();
  const approvalWait = useToolApprovalWait();
  const AgentTranscript = useContext(WorkflowAgentTranscriptViewContext);
  const launch = readWorkflowLaunch(
    input,
    result?.kind === 'text' ? result.content : undefined,
  );
  const runId = launch.runId;
  const { run, loading, unsupported } = useChatWorkflowRun(scope, runId);
  if (scope === undefined || unsupported) return fallback;
  // A settled step with no run, such as a refused or failed launch, keeps
  // the row that shows why.
  if (result !== null && runId === undefined) return fallback;
  // A call held for approval keeps the row that says it's waiting.
  if (
    result === null &&
    approvalWait.isCallWaiting({
      toolName: 'Workflow',
      input,
      ...(toolUseId ? { toolUseId } : {}),
    })
  )
    return fallback;
  return (
    <WorkflowRunCard
      workflowName={launch.workflowName}
      summary={launch.summary ?? ''}
      toolUseId={toolUseId}
      launched={runId !== undefined}
      detailsElsewhere={false}
      run={run}
      loading={loading}
      markdownOptions={resultOptions(proseOptions)}
      {...(AgentTranscript !== null &&
      scope !== undefined &&
      runId !== undefined
        ? {
            renderAgentTranscript: (
              agentId: string,
              resultPreview: string | undefined,
            ): ReactNode => (
              <AgentTranscript
                scope={scope}
                runId={runId}
                agentId={agentId}
                resultPreview={resultPreview}
              />
            ),
          }
        : {})}
    />
  );
}
