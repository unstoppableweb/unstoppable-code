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

/**
 * Renders a workflow agent's transcript inside its expanded card. The host
 * reads it: `AgentBlockCard` mounts its sub-blocks only once the card is
 * expanded, so the read happens on first expand.
 */
export type WorkflowAgentTranscriptRenderer = (
  agentId: string,
  resultPreview: string | undefined,
) => ReactNode;

/** What an agent's card shows when it has no transcript to show. */
export function WorkflowAgentTranscriptFallback({
  resultPreview,
  tooLarge = false,
}: {
  resultPreview: string | undefined;
  /** That computer's transcript is past what this window takes (CAN-9791). */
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

/**
 * Render a single workflow agent using the shared "Sub Agent" card so workflow
 * agents look and behave exactly like the agents launched by the `Agent` tool.
 */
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
  /** How the result's Markdown renders, such as a chat's image checks. */
  markdownOptions?: ComponentProps<typeof Markdown>['options'];
  /** Each agent's transcript; without it an agent shows its result preview. */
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

  // Fall back to a single synthetic phase when a run-state reports agents but
  // no phase records, so agents never silently vanish.
  const effectivePhases: readonly WorkflowRunCardPhase[] =
    run.phases.length > 0
      ? run.phases
      : run.agents.length > 0
        ? [{ title: 'Agents' }]
        : [];

  // Assign every agent to exactly one phase bucket (prefer a phase-title match,
  // then a 1-based phaseIndex match). Unmatched agents fall into the last phase
  // so none silently vanish, and no agent renders under two phases.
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
      {/* Aggregate header: counts only, recorded. */}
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

      {/* Phases → agents. Agent labels, prompts, tool activity, results, and
          transcripts are conversation content: blocked from session replay. */}
      <div className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-3`}>
        {effectivePhases.map((phase, phaseIndex) => {
          const phaseAgents = agentsByPhase[phaseIndex] ?? [];
          return (
            <div
              key={`${phase.title}-${phaseIndex}`}
              className="flex flex-col gap-1.5"
            >
              <div className="flex items-baseline gap-2">
                <span className="text-xs font-semibold fg-primary/70">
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

      {/* Final result */}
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
