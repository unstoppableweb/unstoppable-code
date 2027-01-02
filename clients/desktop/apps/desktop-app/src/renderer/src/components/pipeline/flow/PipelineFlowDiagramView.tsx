import { ControlButton } from '@canopy/ui-shared/components';
import type { ComponentProps } from 'react';
import {
  WorkflowNodeSurface,
  WorkflowNodeSection,
} from '@canopy/ui-shared/components';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type JSX,
} from 'react';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  useReactFlow,
  useStore,
  type FitViewOptions,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type {
  Pipeline,
  ExecutionState,
} from '@canopy/execution-engine/types/pipeline';
import {
  buildDefinitionFlow,
  buildExecutionFlow,
  MATRIX_SUMMARY_ROW_HEIGHT,
  JOB_HEADER_HEIGHT,
  STEP_ROW_GAP,
  STEP_ROW_HEIGHT,
  STEP_LIST_PADDING_BOTTOM,
  STEP_LIST_PADDING_TOP,
  type PipelineFlowMatrixSummary,
  type PipelineFlowStatus,
  type PipelineJobNode,
} from '@/lib/pipelineFlowGraph';
import { runStatusGlyphState } from '@canopy/ui-shared/lib';
import { Button, EmptyState, StatusGlyph } from '@canopy/ui-shared/components';
import { PlusIcon, SparkleIcon } from '@canopy/ui-shared/icons/AppIcons';

const STATUS_TONE: Record<
  PipelineFlowStatus,
  ComponentProps<typeof WorkflowNodeSurface>['tone']
> = {
  success: 'success',
  failure: 'failed',
  running: 'active',
  restarting: 'active',
  paused: 'paused',
  queued: 'neutral',
  pending: 'neutral',
  cancelled: 'neutral',
  skipped: 'neutral',
  none: 'neutral',
};

function FlowStatusGlyph({
  status,
  size,
}: {
  readonly status: PipelineFlowStatus;
  readonly size: 12 | 14;
}): JSX.Element | null {
  const state = runStatusGlyphState(status);
  return state === null ? null : <StatusGlyph state={state} size={size} />;
}

interface FlowInteraction {
  onSelectJob?: (jobId: string) => void;
  onSelectStep?: (jobId: string, stepIndex: number) => void;
  onAddStep?: (jobId: string) => void;
}

const FlowInteractionContext = createContext<FlowInteraction>({});

function MatrixSummaryBody({
  jobId,
  summary,
}: {
  jobId: string;
  summary: PipelineFlowMatrixSummary;
}): JSX.Element | null {
  const lines = [
    summary.expandingLabel,
    summary.emptyLabel,
    summary.variantCountLabel,
    summary.completionLabel,
    summary.breakdownLabel,
    summary.maxParallelLabel,
  ].filter((line): line is string => line !== undefined && line !== '');

  if (lines.length === 0) {
    return null;
  }

  return (
    <WorkflowNodeSection
      kind="matrix"
      top={STEP_LIST_PADDING_TOP}
      bottom={STEP_LIST_PADDING_BOTTOM}
      data-testid={`pipeline-flow-matrix-summary-${jobId}`}
    >
      {lines.map((line) => (
        <span
          key={line}
          className="truncate text-3xs fg-secondary"
          style={{ height: MATRIX_SUMMARY_ROW_HEIGHT }}
        >
          {line}
        </span>
      ))}
    </WorkflowNodeSection>
  );
}

function PipelineJobNodeView({
  data,
  sourcePosition,
  targetPosition,
}: NodeProps<PipelineJobNode>): JSX.Element {
  const { onSelectJob, onSelectStep, onAddStep } = useContext(
    FlowInteractionContext,
  );
  return (
    <WorkflowNodeSurface
      tone={STATUS_TONE[data.status]}
      selected={data.selected}
    >
      <Handle
        type="target"
        position={targetPosition ?? Position.Top}
        className="!opacity-0"
      />
      <ControlButton
        type="button"
        presentation="diagram-job"
        style={{ height: JOB_HEADER_HEIGHT }}
        onClick={(e): void => {
          e.stopPropagation();
          onSelectJob?.(data.jobId);
        }}
      >
        <FlowStatusGlyph status={data.status} size={14} />
        <span className="min-w-0 flex-1 truncate text-xs font-medium fg-primary">
          {data.label}
        </span>
        {data.matrix !== undefined && (
          <span className="shrink-0 font-mono text-3xs fg-secondary">
            matrix
          </span>
        )}
        {data.steps.length > 0 && (
          <span className="shrink-0 text-3xs fg-secondary">
            {data.steps.length}
          </span>
        )}
      </ControlButton>
      {data.matrix !== undefined && (
        <MatrixSummaryBody jobId={data.jobId} summary={data.matrix} />
      )}
      {(data.steps.length > 0 || data.canAddStep === true) && (
        <WorkflowNodeSection
          kind="steps"
          top={STEP_LIST_PADDING_TOP}
          bottom={STEP_LIST_PADDING_BOTTOM}
          rowGap={STEP_ROW_GAP}
        >
          {data.steps.map((step) => {
            const stepSelected = data.selectedStepIndex === step.stepIndex;
            return (
              <ControlButton
                key={step.stepIndex}
                type="button"
                presentation="diagram-step"
                appearance={stepSelected}
                style={{ height: STEP_ROW_HEIGHT }}
                onClick={(e): void => {
                  e.stopPropagation();
                  onSelectStep?.(data.jobId, step.stepIndex);
                }}
              >
                <FlowStatusGlyph status={step.status} size={12} />
                <span className="min-w-0 flex-1 truncate text-2xs fg-primary/80">
                  {step.label}
                </span>
              </ControlButton>
            );
          })}
          {data.canAddStep === true && onAddStep && (
            <div className="nodrag flex shrink-0">
              <Button
                variant="ghost"
                size="compact"
                data-testid="pipeline-flow-add-step"
                onClick={(e): void => {
                  e.stopPropagation();
                  onAddStep(data.jobId);
                }}
              >
                <PlusIcon size="xs" aria-hidden="true" />
                Add step
              </Button>
            </div>
          )}
        </WorkflowNodeSection>
      )}
      <Handle
        type="source"
        position={sourcePosition ?? Position.Bottom}
        className="!opacity-0"
      />
    </WorkflowNodeSurface>
  );
}

const NODE_TYPES: NodeTypes = { pipelineJob: PipelineJobNodeView };

const PIPELINE_FLOW_FIT_VIEW_OPTIONS: FitViewOptions = {
  padding: { top: '16px', right: '16px', bottom: '16px', left: '56px' },
};

function FitViewOnResize(): null {
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  const { fitView } = useReactFlow();
  const fittedSizeRef = useRef<string | null>(null);
  useEffect(() => {
    if (width <= 0 || height <= 0) return;
    const size = `${width}x${height}`;
    if (fittedSizeRef.current === size) return;
    fittedSizeRef.current = size;
    void fitView(PIPELINE_FLOW_FIT_VIEW_OPTIONS);
  }, [fitView, height, width]);
  return null;
}

export type PipelineFlowSource =
  | { kind: 'definition'; pipeline: Pipeline; jobOrder: string[] }
  | { kind: 'execution'; state: ExecutionState; jobOrder: string[] };

export type PipelineFlowSelection =
  | { type: 'job'; jobId: string }
  | { type: 'step'; jobId: string; stepIndex: number };

export function PipelineFlowDiagram({
  source,
  selection,
  onSelectJob,
  onSelectStep,
  onAddStep,
  onAddFirstJob,
  onAskAssistant,
}: {
  source: PipelineFlowSource;
  selection?: PipelineFlowSelection;
  onSelectJob?: (jobId: string) => void;
  onSelectStep?: (jobId: string, stepIndex: number) => void;
  onAddStep?: (jobId: string) => void;
  onAddFirstJob?: () => void;
  onAskAssistant?: () => void;
}): JSX.Element {
  const addStepJobId = onAddStep ? selection?.jobId : undefined;
  const { nodes, edges } = useMemo(() => {
    const flow =
      source.kind === 'definition'
        ? buildDefinitionFlow(
            source.pipeline,
            source.jobOrder,
            undefined,
            addStepJobId !== undefined ? { addStepJobId } : {},
          )
        : buildExecutionFlow(source.state, source.jobOrder);
    return {
      edges: flow.edges,
      nodes: flow.nodes.map((node) => ({
        ...node,
        data: {
          ...node.data,
          selected:
            selection?.type === 'job' && selection.jobId === node.data.jobId,
          selectedStepIndex:
            selection?.type === 'step' && selection.jobId === node.data.jobId
              ? selection.stepIndex
              : undefined,
        },
      })),
    };
  }, [addStepJobId, selection, source]);

  const interaction = useMemo<FlowInteraction>(
    () => ({ onSelectJob, onSelectStep, onAddStep }),
    [onAddStep, onSelectJob, onSelectStep],
  );

  if (onAddFirstJob && source.kind === 'definition' && nodes.length === 0) {
    return (
      <div
        className="flex h-full items-center justify-center p-6"
        data-testid="pipeline-flow-empty"
      >
        <EmptyState
          title="No jobs yet"
          subtitle="Tell the assistant what it should do, and it builds the flow here."
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {onAskAssistant ? (
                <Button
                  variant="primary"
                  size="compact"
                  onClick={onAskAssistant}
                  data-testid="pipeline-flow-ask-assistant"
                >
                  <SparkleIcon aria-hidden="true" />
                  Describe it to the assistant
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="compact"
                onClick={onAddFirstJob}
                data-testid="pipeline-flow-add-first-job"
              >
                <PlusIcon aria-hidden="true" />
                Add the first job
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  return (
    <FlowInteractionContext.Provider value={interaction}>
      <ReactFlow<PipelineJobNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        fitView
        fitViewOptions={PIPELINE_FLOW_FIT_VIEW_OPTIONS}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable
        proOptions={{ hideAttribution: true }}
      >
        <Background />
        <Controls
          showInteractive={false}
          fitViewOptions={PIPELINE_FLOW_FIT_VIEW_OPTIONS}
        />
        <FitViewOnResize />
      </ReactFlow>
    </FlowInteractionContext.Provider>
  );
}
