import type { ComponentProps, JSX, ReactNode } from 'react';
import {
  Stack,
  AgentBlockCard,
  EmptyStateRow,
  LoadingSpinner,
  Markdown,
  Surface,
} from '@canopy/ui-shared/components';
import { formatTokenCount, formatDuration } from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type {
  WorkflowRunCardAgent,
  WorkflowRunCardPhase,
  WorkflowRunCardState,
} from './workflow-run-types';

export type WorkflowAgentTranscriptRenderer = (
  agentId: string,
  resultPreview: string | undefined,
) => ReactNode;

export function WorkflowAgentTranscriptFallback({
  resultPreview,
  tooLarge = false,
}: {
  resultPreview: string | undefined;
  tooLarge?: boolean;
}): JSX.Element {
  return (
    <div className="py-1 text-xs fg-secondary">
      {tooLarge
        ? 'This transcript is too large to show here.'
        : (resultPreview ?? 'No transcript available.')}
    </div>
  );
}

function WorkflowAgentBlock({
  agent,
  renderAgentTranscript,
}: {
  agent: WorkflowRunCardAgent;
  renderAgentTranscript: WorkflowAgentTranscriptRenderer | undefined;
}): JSX.Element {
  const isRunning = agent.state !== 'done' && agent.state !== 'error';
  const isError = agent.state === 'error';

  const hasUsage =
    (agent.tokens != null && agent.tokens > 0) ||
    (agent.toolCalls != null && agent.toolCalls > 0) ||
    (agent.durationMs != null && agent.durationMs > 0) ||
    Boolean(agent.model) ||
    (isRunning && Boolean(agent.lastToolSummary));

  const usageOverride = hasUsage ? (
    <>
      {agent.tokens != null && agent.tokens > 0 && (
        <span>{formatTokenCount(agent.tokens)} tokens</span>
      )}
      {agent.toolCalls != null && agent.toolCalls > 0 && (
        <span>
          {agent.toolCalls} {agent.toolCalls === 1 ? 'tool call' : 'tool calls'}
        </span>
      )}
      {agent.durationMs != null && agent.durationMs > 0 && (
        <span>{formatDuration(agent.durationMs)}</span>
      )}
      {agent.model && <span className="max-w-40 truncate">{agent.model}</span>}
      {isRunning && agent.lastToolSummary && (
        <span className="truncate fg-secondary/80">
          {agent.lastToolName ? `${agent.lastToolName}: ` : ''}
          {agent.lastToolSummary}
        </span>
      )}
    </>
  ) : undefined;

  return (
    <AgentBlockCard
      subagentType={agent.agentType}
      description={agent.label}
      isRunning={isRunning}
      isError={isError}
      usage={hasUsage ? {} : undefined}
      usageOverride={usageOverride}
      {...(agent.resultPreview ? { result: agent.resultPreview } : {})}
      subBlocks={
        <>
          {agent.promptPreview && (
            <Surface variant="subtle" corner="8">
              <div className="flex flex-col px-2.5 py-1.5 gap-1">
                <div className="text-3xs font-medium fg-secondary/80">
                  Prompt
                </div>
                <div className="max-h-32 overflow-auto whitespace-pre-wrap text-2xs fg-secondary">
                  {agent.promptPreview}
                </div>
              </div>
            </Surface>
          )}
          {renderAgentTranscript ? (
            renderAgentTranscript(agent.agentId, agent.resultPreview)
          ) : (
            <WorkflowAgentTranscriptFallback
              resultPreview={agent.resultPreview}
            />
          )}
        </>
      }
    />
  );
}

export function WorkflowRunView({
  run,
  loading,
  markdownOptions,
  renderAgentTranscript,
}: {
  run: WorkflowRunCardState | null;
  loading: boolean;
  markdownOptions?: ComponentProps<typeof Markdown>['options'];
  renderAgentTranscript?: WorkflowAgentTranscriptRenderer;
}): JSX.Element {
  if (!run) {
    return (
      <div className="flex items-center gap-2 py-6 text-s fg-secondary">
        {loading ? (
          <>
            <LoadingSpinner tone="active" /> Loading workflow…
          </>
        ) : (
          'Workflow details are not available yet.'
        )}
      </div>
    );
  }

  const doneCount = run.agents.filter((a) => a.state === 'done').length;

  const effectivePhases: readonly WorkflowRunCardPhase[] =
    run.phases.length > 0
      ? run.phases
      : run.agents.length > 0
        ? [{ title: 'Agents' }]
        : [];

  const agentsByPhase: WorkflowRunCardAgent[][] = effectivePhases.map(() => []);
  for (const agent of run.agents) {
    let target = effectivePhases.findIndex((p) => p.title === agent.phaseTitle);
    if (
      target < 0 &&
      agent.phaseIndex >= 1 &&
      agent.phaseIndex <= effectivePhases.length
    ) {
      target = agent.phaseIndex - 1;
    }
    if (target < 0) {
      target = effectivePhases.length - 1;
    }
    if (target >= 0) {
      agentsByPhase[target].push(agent);
    }
  }

  return (
    <Stack gap="group">
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs fg-secondary">
        <span>
          {doneCount}/{run.agents.length || run.agentCount || 0} agents done
        </span>
        {run.totalTokens != null && run.totalTokens > 0 && (
          <span>{formatTokenCount(run.totalTokens)} tokens</span>
        )}
        {run.totalToolCalls != null && run.totalToolCalls > 0 && (
          <span>{run.totalToolCalls} tool calls</span>
        )}
        {run.durationMs != null && run.durationMs > 0 && (
          <span>{formatDuration(run.durationMs)}</span>
        )}
      </div>

      <div className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-3`}>
        {effectivePhases.map((phase, phaseIndex) => {
          const phaseAgents = agentsByPhase[phaseIndex] ?? [];
          return (
            <div
              key={`${phase.title}-${phaseIndex}`}
              className="flex flex-col gap-1.5"
            >
              <div className="flex items-baseline gap-2">
                <span className="text-xs font-medium fg-primary/70">
                  {phase.title}
                </span>
                {phase.detail && (
                  <span className="truncate text-2xs fg-secondary">
                    {phase.detail}
                  </span>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                {phaseAgents.map((agent) => (
                  <WorkflowAgentBlock
                    key={agent.agentId}
                    agent={agent}
                    renderAgentTranscript={renderAgentTranscript}
                  />
                ))}
                {phaseAgents.length === 0 && (
                  <EmptyStateRow title="No agents yet." />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {run.result && (
        <Stack gap="tight">
          <div className="text-xs font-medium fg-secondary">Result</div>
          <Surface variant="sunken" corner="8" className="max-w-none">
            <div
              className={`prose prose-sm dark:prose-invert break-words px-3 py-2 ${REPLAY_BLOCK_CLASS}`}
            >
              <Markdown options={markdownOptions}>{run.result}</Markdown>
            </div>
          </Surface>
        </Stack>
      )}
    </Stack>
  );
}
