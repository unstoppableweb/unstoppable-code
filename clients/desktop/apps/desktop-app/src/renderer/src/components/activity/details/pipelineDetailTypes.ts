import type {
  PipelineDetailsDefinitionTarget,
  PipelineDetailsSelection,
} from './PipelineDetailsNav';

export interface BreadcrumbEntry {
  executionId: string;
  label: string;
}

export interface ArchivedPipelineSource {
  projectId: string;
  containerId: string;
}

export interface PipelineExecutionDetailTarget {
  viewStack?: readonly BreadcrumbEntry[];
  jobId?: string;
  variantJobId?: string;
  entry?: 'cost' | 'definition';
}

export interface PipelineExecutionDetailRevealTarget extends PipelineExecutionDetailTarget {
  nonce: string | number;
}

export type PipelineDetailDestination =
  | 'worker'
  | 'definition'
  | 'plan'
  | 'chat'
  | 'report-chat'
  | 'debug'
  | 'pipeline-follow-up'
  | 'report';

export function isPipelineDetailsDefinitionSelection(
  selection: PipelineDetailsSelection,
): selection is PipelineDetailsDefinitionTarget {
  return (
    selection !== null &&
    'entry' in selection &&
    selection.entry === 'definition'
  );
}
