'use client';

import { useState, type ComponentProps, type JSX, type ReactNode } from 'react';
import {
  Surface,
  ThinkingSpinner,
  TranscriptCard,
  TranscriptCardFold,
} from '@canopy/ui-shared/components';
import { WorkflowIcon } from '@canopy/ui-shared/icons';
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
    <div className="py-1">
      <TranscriptCard
        data-testid="workflow-block"
        data-tool-use-id={toolUseId}
        data-launched={launched ? 'true' : 'false'}
      >
        <TranscriptCardFold
          expanded={expanded}
          onToggle={() => setExpanded((prev) => !prev)}
          label={`${expanded ? 'Collapse' : 'Expand'} ${workflowName}`}
          icon={<WorkflowIcon />}
          title={workflowName}
          detail={summary}
          end={
            isRunning || (launched && total > 0) ? (
              <>
                {isRunning && <ThinkingSpinner tone="accent" />}
                {launched && total > 0 && (
                  <span className="tabular-nums">
                    {doneCount}/{total}
                  </span>
                )}
              </>
            ) : undefined
          }
        >
          <Surface variant="section" padding="section-compact">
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
        </TranscriptCardFold>
        {footer ? (
          <Surface variant="section" boundary="top">
            {footer}
          </Surface>
        ) : null}
      </TranscriptCard>
    </div>
  );
}
