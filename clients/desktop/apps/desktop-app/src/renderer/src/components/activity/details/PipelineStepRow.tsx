import { memo, useEffect, useRef, useState, type JSX } from 'react';
import type {
  NormalizedStep,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import { MATRIX_JOB_ID_PREFIX } from '@canopy/execution-engine/pipelines/matrix';
import { isStepDefaultExpanded } from '@/lib/pipelineDetailsView';
import type { SelectedStepSource } from '@/lib/pipelineAttemptTimeline';
import { pipelineStatusBadge, pipelineStatusGlyphState } from '../utils';
import {
  ListRow,
  Badge,
  StatusGlyph,
  Surface,
} from '@canopy/ui-shared/components';
import { PipelineTimer } from '../PipelineTimer';
import { ChevronIcon } from '@canopy/ui-shared/icons';
import { PipelineStepDetail } from './PipelineStepDetail';
import type { PipelineStepBillingOwnerKind } from '@canopy/ui-app';
import type { ArchivedPipelineSource } from './pipelineDetailTypes';
import {
  stepSessionKey,
  useRetainedSessionValue,
  useSessionWriter,
} from './pipelineDetailSession';

interface PipelineStepRowProps {
  stepDef: NormalizedStep;
  stepResult: StepResult | undefined;
  executionId: string;
  jobId: string;
  attempt: number;
  iteration: number;
  source: SelectedStepSource;
  onViewWorker?: (workerId: string) => void;
  archivedSource?: ArchivedPipelineSource;
  logsEnabled?: boolean;
  costAmount?: string;
  ownerKind?: PipelineStepBillingOwnerKind;
}

function hasTimingData(
  startedAt: string | undefined,
  completedAt: string | undefined,
): boolean {
  return startedAt !== undefined || completedAt !== undefined;
}

function PipelineStepRowComponent({
  stepDef,
  stepResult,
  executionId,
  jobId,
  attempt,
  iteration,
  source,
  onViewWorker,
  archivedSource,
  logsEnabled,
  costAmount,
  ownerKind,
}: PipelineStepRowProps): JSX.Element {
  const sessionKey = stepSessionKey({
    executionId,
    jobId,
    stepId: stepDef.id,
    source,
    attempt,
    iteration,
  });
  const retainedExpanded = useRetainedSessionValue(
    (session) => session.stepExpanded[sessionKey],
  );
  const writeSession = useSessionWriter();
  const [expanded, setExpanded] = useState<boolean>(
    retainedExpanded ?? isStepDefaultExpanded(stepResult),
  );
  const userToggledRef = useRef(retainedExpanded !== undefined);
  const status = stepResult?.status ?? 'pending';
  const isRunning = status === 'running';

  useEffect(() => {
    if (!userToggledRef.current && status === 'running') {
      setExpanded(true);
    }
  }, [status]);

  return (
    <Surface
      variant="subtle"
      className="overflow-hidden"
      data-testid={
        jobId.startsWith(MATRIX_JOB_ID_PREFIX)
          ? `pipeline-step-${jobId}-${stepDef.id}`
          : `pipeline-step-${stepDef.id}`
      }
    >
      <ListRow
        shape="square"
        size="lg"
        aria-expanded={expanded}
        onClick={(): void => {
          userToggledRef.current = true;
          const next = !expanded;
          setExpanded(next);
          writeSession((previous) => ({
            ...previous,
            stepExpanded: { ...previous.stepExpanded, [sessionKey]: next },
          }));
        }}
        icon={
          <span className="flex items-center gap-2">
            <ChevronIcon open={expanded} />
            <StatusGlyph state={pipelineStatusGlyphState(status)} />
          </span>
        }
        description={<span className="font-mono text-2xs">{stepDef.id}</span>}
        trailing={
          <span className="flex items-center gap-2">
            {isRunning && <Badge tone="info">Live</Badge>}
            {hasTimingData(
              stepResult?.started_at,
              stepResult?.completed_at,
            ) && (
              <span className="text-2xs fg-secondary">
                <PipelineTimer
                  identity={`step-row:${executionId}:${jobId}:${stepDef.id}:${attempt}:${iteration}`}
                  kind="step"
                  status={status}
                  startedAt={stepResult?.started_at}
                  completedAt={stepResult?.completed_at}
                />
              </span>
            )}
            {costAmount !== undefined ? (
              <span
                className="text-2xs tabular-nums fg-secondary"
                data-testid={`pipeline-step-cost-${stepDef.id}`}
              >
                {costAmount}
              </span>
            ) : null}
            <Badge {...pipelineStatusBadge(status)}>{status}</Badge>
          </span>
        }
      >
        <span className="fg-primary/80">{stepDef.name ?? stepDef.id}</span>
      </ListRow>
      {expanded && (
        <Surface variant="pane" boundary="top">
          <PipelineStepDetail
            executionId={executionId}
            jobId={jobId}
            stepDef={stepDef}
            stepResult={stepResult}
            attempt={attempt}
            iteration={iteration}
            source={source}
            onViewWorker={onViewWorker}
            archivedSource={archivedSource}
            logsEnabled={logsEnabled}
            ownerKind={ownerKind}
          />
        </Surface>
      )}
    </Surface>
  );
}

export const PipelineStepRow = memo(PipelineStepRowComponent);
