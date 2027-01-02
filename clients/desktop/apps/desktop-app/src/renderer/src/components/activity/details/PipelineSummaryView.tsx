import { useMemo, type JSX } from 'react';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import { Stack, Surface } from '@canopy/ui-shared/components';
import {
  PipelineFlowDiagram,
  type PipelineFlowSource,
} from '../../pipeline/flow/PipelineFlowDiagram';
import { PipelineSummaryBar } from './PipelineSummaryBar';

interface PipelineSummaryViewProps {
  state: ExecutionState;
  jobOrder: string[];
  onSelectJob: (jobId: string) => void;
  reportSlot: JSX.Element;
  costPreviewSlot?: JSX.Element | null;
  githubReviewSlot?: JSX.Element | null;
}

export function PipelineSummaryView({
  state,
  jobOrder,
  onSelectJob,
  reportSlot,
  costPreviewSlot,
  githubReviewSlot,
}: PipelineSummaryViewProps): JSX.Element {
  const flowSource = useMemo<PipelineFlowSource>(
    () => ({ kind: 'execution', state, jobOrder }),
    [state, jobOrder],
  );

  return (
    <Stack gap="group" data-testid="pipeline-summary-view">
      <PipelineSummaryBar state={state} />
      {githubReviewSlot}
      {costPreviewSlot}
      <Surface variant="sunken" corner="8" className="overflow-hidden">
        <Surface variant="section" boundary="bottom">
          <div className="px-4 py-2 text-xs font-medium fg-secondary">Flow</div>
        </Surface>
        <div className="h-80">
          <PipelineFlowDiagram
            source={flowSource}
            onSelectJob={onSelectJob}
            onSelectStep={(jobId): void => onSelectJob(jobId)}
          />
        </div>
      </Surface>
      {reportSlot}
    </Stack>
  );
}
