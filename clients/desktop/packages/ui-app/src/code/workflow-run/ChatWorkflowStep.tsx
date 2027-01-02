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

function ImageAltText({ alt }: ComponentPropsWithoutRef<'img'>): JSX.Element {
  return <span className="fg-tertiary">{alt ? alt : 'Image'}</span>;
}

function resultOptions(prose: MarkdownOptions | undefined): MarkdownOptions {
  return markdownOptions(
    { img: ImageAltText },
    prose ?? TRANSCRIPT_MARKDOWN_OPTIONS,
  );
}

export function ChatWorkflowStep({
  scope,
  toolUseId,
  input,
  result,
  fallback,
}: {
  scope: ChatWorkflowRunScope | undefined;
  toolUseId: string | undefined;
  input: string;
  result: ToolCallResult | null;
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
  if (result !== null && runId === undefined) return fallback;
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
