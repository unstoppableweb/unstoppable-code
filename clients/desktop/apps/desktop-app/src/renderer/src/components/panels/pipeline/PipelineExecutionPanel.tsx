import {
  Activity,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import type { JobStatus } from '@/lib/pipelineDetailsView';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import {
  defaultPipelinePanelUiEntry,
  getPipelinePanelSession,
  patchPipelinePanelUi,
  pipelinePanelUiKey,
  resolvePipelinePanelNavExpanded,
  selectPipelinePanelUiEntry,
  usePipelinePanelUiStore,
  type PipelinePanelUiEntry,
} from '@/stores/pipelinePanelUiStore';
import { PipelineExecutionDetail } from '@/components/activity/details/PipelineExecutionDetail';
import { PipelineRunCostProvider } from '@/components/activity/details/PipelineRunCostPanel';
import { isPipelineDetailsCostSelection } from '@/components/activity/details/pipelineRunCostPanelContext';
import { pipelineDetailPanelUiStateKey } from '@/lib/current-ui-state/pipelineDetailUiState';
import type { PipelineDetailsSelection } from '@/components/activity/details/PipelineDetailsNav';
import { isPipelineDetailsDefinitionSelection } from '@/components/activity/details/pipelineDetailTypes';
import type { PipelineDetailNavigation } from '@/components/activity/details/PipelineDetailNavigation';
import { PipelineDetailSessionContext } from '@/components/activity/details/pipelineDetailSession';
import { PipelineNavPreviewController } from '@/components/activity/details/pipelineNavPreviewController';
import type {
  BreadcrumbEntry,
  PipelineExecutionDetailRevealTarget,
} from '@/components/activity/details/pipelineDetailTypes';
import type { CostScopeRef } from '@canopy/protocol/cost-view';
import { PipelinePanelWidthTracker } from './pipelinePanelWidthTracker';

export interface PipelineExecutionPanelProps {
  panelId: string;
  executionId: string;
  owner: { readonly projectId: string; readonly worktreeId: string };
  visible: boolean;
  active?: boolean;
  ownerDocument?: Document;
}

function PipelineRunTitleSync({
  uiKey,
  executionId,
}: {
  uiKey: string;
  executionId: string;
}): null {
  const name = usePipelineRunsStore(
    (state) =>
      state.statesById[executionId]?.pipeline_snapshot.name ??
      state.summaries.find((summary) => summary.id === executionId)
        ?.pipeline_name,
  );
  useEffect(() => {
    if (name === undefined || name.trim() === '') return;
    const current = selectPipelinePanelUiEntry(
      usePipelinePanelUiStore.getState(),
      uiKey,
      executionId,
    );
    if (current?.title === name) return;
    patchPipelinePanelUi(uiKey, executionId, { title: name });
  }, [executionId, name, uiKey]);
  return null;
}

function PipelineRunLoadFailed({
  onRetry,
}: {
  onRetry: () => void;
}): JSX.Element {
  return (
    <div className="flex min-h-0 flex-1 flex-col p-3">
      <Notice
        errorSource="pipeline-execution-panel-load-error"
        intent="destructive"
        title="Couldn't load this run"
        data-testid="pipeline-execution-panel-load-error"
        actions={
          <NoticeButton
            variant="primary"
            data-testid="pipeline-execution-panel-retry"
            onClick={onRetry}
          >
            Try again
          </NoticeButton>
        }
      >
        It may have been deleted, or its details aren't available right now.
      </Notice>
    </div>
  );
}

export function PipelineExecutionPanel({
  panelId,
  executionId,
  owner,
  visible,
  active = false,
  ownerDocument,
}: PipelineExecutionPanelProps): JSX.Element {
  const ownerKey = `${owner.projectId}/${owner.worktreeId}`;
  const uiKey = pipelinePanelUiKey(ownerKey, panelId);
  const auxiliaryWindow =
    ownerDocument !== undefined && ownerDocument !== document;
  const uiStateMetadata = useMemo(
    () => ({
      host: 'panel',
      ownerKey,
      panelId,
      active,
      auxiliaryWindow,
    }),
    [active, auxiliaryWindow, ownerKey, panelId],
  );
  const detailOwner = useMemo(
    () => ({ projectId: owner.projectId, worktreeId: owner.worktreeId }),
    [owner.projectId, owner.worktreeId],
  );
  const costScope = useMemo<CostScopeRef>(
    () => ({
      kind: 'entry',
      projectId: owner.projectId,
      worktreeId: owner.worktreeId,
    }),
    [owner.projectId, owner.worktreeId],
  );

  const retainedEntry = usePipelinePanelUiStore((state) =>
    selectPipelinePanelUiEntry(state, uiKey, executionId),
  );
  const defaultEntry = useMemo(
    () => defaultPipelinePanelUiEntry(executionId),
    [executionId],
  );
  const entry: PipelinePanelUiEntry = retainedEntry ?? defaultEntry;

  const identityRef = useRef({ uiKey, executionId });
  identityRef.current = { uiKey, executionId };
  const patch = useCallback(
    (values: Parameters<typeof patchPipelinePanelUi>[2]): void => {
      const identity = identityRef.current;
      patchPipelinePanelUi(identity.uiKey, identity.executionId, values);
    },
    [],
  );
  const onViewStackChange = useCallback(
    (viewStack: BreadcrumbEntry[]): void => patch({ viewStack }),
    [patch],
  );
  const onSelectionChange = useCallback(
    (selection: PipelineDetailsSelection): void => patch({ selection }),
    [patch],
  );
  const onStatusFilterChange = useCallback(
    (statusFilter: JobStatus | 'all'): void => patch({ statusFilter }),
    [patch],
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [widthTracker] = useState(() => new PipelinePanelWidthTracker());
  const [widthClass, setWidthClass] = useState(widthTracker.getSnapshot);
  useLayoutEffect(() => {
    const syncWidthClass = (): void =>
      setWidthClass(widthTracker.getSnapshot());
    const unsubscribe = widthTracker.subscribe(syncWidthClass);
    widthTracker.observe(rootRef.current);
    syncWidthClass();
    return (): void => {
      unsubscribe();
      widthTracker.disconnect();
    };
  }, [ownerDocument, visible, widthTracker]);
  const navExpanded = resolvePipelinePanelNavExpanded(
    entry.navExpandedOverride,
    widthClass,
  );

  const [navController] = useState(
    () =>
      new PipelineNavPreviewController({
        isExpanded: (): boolean => {
          const identity = identityRef.current;
          return resolvePipelinePanelNavExpanded(
            selectPipelinePanelUiEntry(
              usePipelinePanelUiStore.getState(),
              identity.uiKey,
              identity.executionId,
            )?.navExpandedOverride,
            widthTracker.getSnapshot(),
          );
        },
        setExpanded: (expanded: boolean): void =>
          patch({ navExpandedOverride: expanded }),
        scopeId: panelId,
      }),
  );
  useEffect(() => {
    navController.setEnabled(visible);
  }, [navController, visible]);
  const previousDocumentRef = useRef(ownerDocument);
  useEffect(() => {
    if (previousDocumentRef.current === ownerDocument) return;
    previousDocumentRef.current = ownerDocument;
    navController.dismiss();
  }, [navController, ownerDocument]);
  useEffect(() => (): void => navController.dispose(), [navController]);
  const previousWidthClassRef = useRef(widthClass);
  useEffect(() => {
    if (previousWidthClassRef.current === widthClass) return;
    previousWidthClassRef.current = widthClass;
    navController.dismiss();
  }, [navController, widthClass]);

  const navigation = useMemo<PipelineDetailNavigation>(
    () => ({
      controller: navController,
      expanded: navExpanded,
      ownerDocument,
    }),
    [navExpanded, navController, ownerDocument],
  );

  const session = useMemo(() => getPipelinePanelSession(uiKey), [uiKey]);

  const revealNonce = entry.revealNonce;
  const revealSource = useRef(entry);
  revealSource.current = entry;
  const revealTarget = useMemo<
    PipelineExecutionDetailRevealTarget | undefined
  >(() => {
    if (revealNonce === 0) return undefined;
    const source = revealSource.current;
    const selection = source.selection;
    return {
      nonce: revealNonce,
      viewStack: source.viewStack,
      ...(selection === null
        ? {}
        : isPipelineDetailsCostSelection(selection)
          ? { entry: 'cost' }
          : isPipelineDetailsDefinitionSelection(selection)
            ? { entry: 'definition' }
            : {
                jobId: selection.jobId,
                ...(selection.variantJobId !== undefined
                  ? { variantJobId: selection.variantJobId }
                  : {}),
              }),
    };
  }, [revealNonce]);

  const [everShown, setEverShown] = useState(visible);
  if (visible && !everShown) setEverShown(true);

  const [retryNonce, setRetryNonce] = useState(0);
  const retry = useCallback((): void => {
    setRetryNonce((current) => current + 1);
  }, []);
  const renderLoadFailed = useCallback(
    (): JSX.Element => <PipelineRunLoadFailed onRetry={retry} />,
    [retry],
  );

  return (
    <div
      ref={rootRef}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="pipeline-execution-panel"
      data-execution-id={executionId}
      data-detail-state={visible ? 'active' : 'suspended'}
      data-panel-width={widthClass}
    >
      {everShown ? (
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <PipelineRunCostProvider scope={costScope} executionId={executionId}>
            <PipelineDetailSessionContext.Provider value={session}>
              <PipelineRunTitleSync uiKey={uiKey} executionId={executionId} />
              <PipelineExecutionDetail
                key={retryNonce}
                executionId={executionId}
                owner={detailOwner}
                detailEnabled={visible}
                idScope={panelId}
                viewStack={entry.viewStack}
                onViewStackChange={onViewStackChange}
                selection={entry.selection}
                onSelectionChange={onSelectionChange}
                statusFilter={entry.statusFilter}
                onStatusFilterChange={onStatusFilterChange}
                revealTarget={revealTarget}
                navigation={navigation}
                viewReportInline
                renderLoadFailed={renderLoadFailed}
                uiStateKey={pipelineDetailPanelUiStateKey(uiKey)}
                uiStateMetadata={uiStateMetadata}
              />
            </PipelineDetailSessionContext.Provider>
          </PipelineRunCostProvider>
        </Activity>
      ) : null}
    </div>
  );
}
