'use client';

import { useState, type ComponentProps, type JSX, type ReactNode } from 'react';
import {
  ControlButton,
  Surface,
  ThinkingSpinner,
} from '@canopy/ui-shared/components';
import { ChevronIcon, WorkflowIcon } from '@canopy/ui-shared/icons';
import {
  WorkflowRunView,
  type WorkflowAgentTranscriptRenderer,
} from './WorkflowRunView';
import {
  isTerminalWorkflowRunStatus,
  type WorkflowRunCardState,
} from './workflow-run-types';

export interface WorkflowRunCardProps {
  workflowName: string;
  summary: string;
  /** The step's identity; a turn summary lands on its row by this id. */
  toolUseId?: string;
  /** The run has an id the host can read it by. */
  launched: boolean;
  /** The run is on another computer that this host can't read it from. */
  detailsElsewhere: boolean;
  run: WorkflowRunCardState | null;
  loading: boolean;
  markdownOptions?: ComponentProps<typeof WorkflowRunView>['markdownOptions'];
  renderAgentTranscript?: WorkflowAgentTranscriptRenderer;
  /** Shown under the card, such as the step's full-output control. */
  footer?: ReactNode;
}

/** A chat's workflow step: a header row that expands to the run's agents. */
export function WorkflowRunCard({
  workflowName,
  summary,
  toolUseId,
  launched,
  detailsElsewhere,
  run,
  loading,
  markdownOptions,
  renderAgentTranscript,
  footer,
}: WorkflowRunCardProps): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const isRunning = launched && !isTerminalWorkflowRunStatus(run?.status);
  const doneCount = run?.agents.filter((a) => a.state === 'done').length ?? 0;
  const total = run?.agents.length ?? run?.agentCount ?? 0;

  return (
    <div className="py-1 empty:hidden">
      <Surface
        data-testid="workflow-block"
        data-tool-use-id={toolUseId}
        data-launched={launched ? 'true' : 'false'}
        variant="subtle"
      >
        <ControlButton
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          presentation="workflow-chat-toggle"
        >
          <span className="flex-shrink-0">
            <ChevronIcon open={expanded} />
          </span>
          <span className="flex-shrink-0 fg-special">
            <WorkflowIcon />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="text-xs font-semibold fg-primary/80">
                Workflow
              </span>
              <span className="truncate text-xs fg-secondary">
                {workflowName}
              </span>
              {isRunning && (
                <ThinkingSpinner tone="accent" className="flex-shrink-0" />
              )}
            </span>
            {summary && (
              <span className="mt-0.5 block truncate text-2xs fg-secondary">
                {summary}
              </span>
            )}
          </span>
          {launched && total > 0 && (
            <span className="flex-shrink-0 text-2xs fg-secondary">
              {doneCount}/{total}
            </span>
          )}
        </ControlButton>
        {expanded && (
          <Surface variant="section" boundary="top" padding="section-compact">
            {detailsElsewhere ? (
              <div className="py-2 text-xs fg-secondary">
                Workflow details are on the other computer.
              </div>
            ) : !launched ? (
              <div className="py-2 text-xs fg-secondary">
                Launching workflow…
              </div>
            ) : (
              <WorkflowRunView
                run={run}
                loading={loading}
                markdownOptions={markdownOptions}
                renderAgentTranscript={renderAgentTranscript}
              />
            )}
          </Surface>
        )}
        {footer}
      </Surface>
    </div>
  );
}
