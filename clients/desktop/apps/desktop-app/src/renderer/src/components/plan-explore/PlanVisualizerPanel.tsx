import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { RefreshSpinner } from '../shared/loading/spinners/RefreshSpinner';
import { PlanSequenceDiagram } from './diagram/PlanSequenceDiagram';
import { PlanLogicDiffDiagram } from './diagram/PlanLogicDiffDiagram';
import { PlanDataModelDiffDiagram } from './diagram/PlanDataModelDiffDiagram';
import { usePlanDiagramViews } from './diagram/usePlanDiagramViews';
import type { DiagramSearchHandle } from '@canopy/ui-app/find';
import type { AddNodeCommentInput } from './usePlanComments';
import {
  Surface,
  Button,
  SegmentedControl,
} from '@canopy/ui-shared/components';

type VisualizerTab = 'sequence' | 'logicDiff' | 'dataModelDiff';

export interface DiagramNodeRevealRequest {
  requestId: number;
  diagramKind: VisualizerTab;
  nodeId: string;
}

export interface PlanVisualizerPanelProps {
  plan: TrackedPlanData;
  onAddNodeComment?: (input: AddNodeCommentInput) => void;
  revealNodeRequest?: DiagramNodeRevealRequest | null;
  onSearchContextChange?: () => void;
}

export const PlanVisualizerPanel = forwardRef<
  DiagramSearchHandle,
  PlanVisualizerPanelProps
>(function PlanVisualizerPanel(
  { plan, onAddNodeComment, revealNodeRequest, onSearchContextChange },
  ref,
): JSX.Element {
  const [activeTab, setActiveTab] = useState<VisualizerTab>('sequence');
  const diagramsLoaded = usePlanDiagramViews() !== null;

  const sequenceSearchRef = useRef<DiagramSearchHandle | null>(null);
  const logicDiffSearchRef = useRef<DiagramSearchHandle | null>(null);
  const dataModelSearchRef = useRef<DiagramSearchHandle | null>(null);

  const sequence = plan.diagrams?.sequence;
  const logicDiff = plan.diagrams?.logicDiff;
  const dataModelDiff = plan.diagrams?.dataModelDiff;

  const dataModelPresent = dataModelDiff !== undefined;

  const resolvedTab: VisualizerTab =
    activeTab === 'dataModelDiff' && !dataModelPresent
      ? logicDiff !== undefined
        ? 'logicDiff'
        : 'sequence'
      : activeTab;

  const activeArtifact = plan.diagrams?.[resolvedTab];

  useEffect(() => {
    if (resolvedTab !== activeTab) {
      setActiveTab(resolvedTab);
    }
  }, [resolvedTab, activeTab]);

  useEffect(() => {
    if (diagramsLoaded) {
      onSearchContextChange?.();
    }
  }, [activeArtifact, onSearchContextChange, resolvedTab, diagramsLoaded]);

  const activeRef =
    useCallback((): React.RefObject<DiagramSearchHandle | null> => {
      if (resolvedTab === 'dataModelDiff') {
        return dataModelSearchRef;
      }
      if (resolvedTab === 'logicDiff') {
        return logicDiffSearchRef;
      }
      return sequenceSearchRef;
    }, [resolvedTab]);

  useEffect(() => {
    if (!revealNodeRequest) {
      return undefined;
    }
    const targetTab: VisualizerTab =
      revealNodeRequest.diagramKind === 'dataModelDiff' && dataModelPresent
        ? 'dataModelDiff'
        : revealNodeRequest.diagramKind === 'dataModelDiff'
          ? logicDiff !== undefined
            ? 'logicDiff'
            : 'sequence'
          : revealNodeRequest.diagramKind;
    if (resolvedTab !== targetTab) {
      setActiveTab(targetTab);
      return undefined;
    }
    if (!diagramsLoaded) {
      return undefined;
    }
    const nodeId = revealNodeRequest.nodeId;
    const frame = window.requestAnimationFrame(() => {
      activeRef().current?.reveal(nodeId);
    });
    return (): void => window.cancelAnimationFrame(frame);
  }, [
    revealNodeRequest,
    resolvedTab,
    dataModelPresent,
    logicDiff,
    activeRef,
    diagramsLoaded,
  ]);

  useImperativeHandle(
    ref,
    (): DiagramSearchHandle => ({
      search: (query: string): string[] =>
        activeRef().current?.search(query) ?? [],
      reveal: (nodeId: string): void => activeRef().current?.reveal(nodeId),
      clear: (): void => {
        sequenceSearchRef.current?.clear();
        logicDiffSearchRef.current?.clear();
        dataModelSearchRef.current?.clear();
      },
    }),
    [activeRef],
  );

  const [requested, setRequested] = useState(false);
  const requestTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestedDiagramsRef = useRef<TrackedPlanData['diagrams']>(
    plan.diagrams,
  );

  const backendGenerating = useMemo(
    () =>
      sequence?.status === 'generating' ||
      logicDiff?.status === 'generating' ||
      dataModelDiff?.status === 'generating',
    [sequence?.status, logicDiff?.status, dataModelDiff?.status],
  );
  const isGenerating = requested || backendGenerating;

  useEffect(() => {
    if (requested && plan.diagrams !== requestedDiagramsRef.current) {
      setRequested(false);
    }
  }, [requested, plan.diagrams]);

  useEffect(
    () => (): void => {
      if (requestTimer.current) {
        clearTimeout(requestTimer.current);
      }
    },
    [],
  );

  const hasAnyDiagram =
    sequence !== undefined ||
    logicDiff !== undefined ||
    dataModelDiff !== undefined;

  const showDataModelTab = dataModelPresent;

  const handleGenerate = useCallback((): void => {
    if (requested) {
      return;
    }
    requestedDiagramsRef.current = plan.diagrams;
    setRequested(true);
    if (requestTimer.current) {
      clearTimeout(requestTimer.current);
    }
    requestTimer.current = setTimeout(() => setRequested(false), 12_000);
    void window.api.activity.plans.generateDiagrams({
      projectId: plan.projectId,
      worktreeId: plan.worktreeId,
      planId: plan.id,
    });
  }, [requested, plan.diagrams, plan.projectId, plan.worktreeId, plan.id]);

  const generateLabel = isGenerating
    ? 'Generating…'
    : hasAnyDiagram
      ? 'Refresh'
      : 'Generate diagrams';

  return (
    <div
      data-testid="plan-explore-visualizer-panel"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <Surface variant="section" boundary="bottom" className="shrink-0">
        <div className="flex shrink-0 flex-wrap items-center gap-1 px-2 py-1.5">
          <SegmentedControl
            label="Diagram type"
            semantics="tabs"
            width="content"
            value={resolvedTab}
            onChange={setActiveTab}
            options={[
              { value: 'sequence', label: 'Sequence' },
              { value: 'logicDiff', label: 'Current/Planned/Diff' },
              ...(showDataModelTab
                ? [
                    {
                      value: 'dataModelDiff' as const,
                      label: 'Data model',
                      dataTestId: 'plan-visualizer-data-model-tab',
                    },
                  ]
                : []),
            ]}
          />
          <Button
            size="compact"
            className="ml-auto"
            data-testid="plan-visualizer-generate"
            onClick={handleGenerate}
            disabled={requested}
          >
            <RefreshSpinner spinning={isGenerating} size="sm" />
            {generateLabel}
          </Button>
        </div>
      </Surface>

      <div
        className={`${POSTHOG_REPLAY_BLOCK_CLASS} flex min-h-0 flex-1 flex-col`}
      >
        {resolvedTab === 'sequence' && (
          <PlanSequenceDiagram
            ref={sequenceSearchRef}
            artifact={sequence}
            onGenerate={handleGenerate}
            isGenerating={isGenerating}
            onAddNodeComment={onAddNodeComment}
          />
        )}
        {resolvedTab === 'logicDiff' && (
          <PlanLogicDiffDiagram
            ref={logicDiffSearchRef}
            artifact={logicDiff}
            onGenerate={handleGenerate}
            isGenerating={isGenerating}
            onAddNodeComment={onAddNodeComment}
          />
        )}
        {resolvedTab === 'dataModelDiff' && (
          <PlanDataModelDiffDiagram
            ref={dataModelSearchRef}
            artifact={dataModelDiff}
            onGenerate={handleGenerate}
            isGenerating={isGenerating}
            onAddNodeComment={onAddNodeComment}
          />
        )}
      </div>
    </div>
  );
});

PlanVisualizerPanel.displayName = 'PlanVisualizerPanel';
