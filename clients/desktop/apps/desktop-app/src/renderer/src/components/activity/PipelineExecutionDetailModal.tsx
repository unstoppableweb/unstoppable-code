import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { PipelineIcon } from '@canopy/ui-shared/icons';
import { DialogModal } from '@canopy/ui-shared/components';
import type { PipelineDetailOwner } from '@/stores/pipelineDetailCoordinator';
import { PipelineExecutionDetail } from './details/PipelineExecutionDetail';
import type {
  ArchivedPipelineSource,
  BreadcrumbEntry,
  PipelineDetailDestination,
  PipelineExecutionDetailRevealTarget,
} from './details/pipelineDetailTypes';
import type { PipelineExecutionActions } from './usePipelineExecutionActions';
import { PIPELINE_DETAIL_MODAL_UI_STATE_KEY } from '@/lib/current-ui-state/pipelineDetailUiState';

export { PIPELINE_DETAIL_MODAL_UI_STATE_KEY };

export type { BreadcrumbEntry } from './details/pipelineDetailTypes';

interface PipelineExecutionDetailModalProps {
  executionId: string;
  onClose: () => void;
  initialJobId?: string;
  initialViewStack?: BreadcrumbEntry[];
  revealTarget?: PipelineExecutionDetailRevealTarget;
  actions?: PipelineExecutionActions;
  archivedSource?: ArchivedPipelineSource;
  detailOwner?: PipelineDetailOwner | null;
}

function ReportTitle({
  title,
  onTitle,
}: {
  title: string;
  onTitle: (title: string) => void;
}): null {
  useLayoutEffect(() => {
    onTitle(title);
  }, [onTitle, title]);
  return null;
}

export function PipelineExecutionDetailModal({
  executionId,
  onClose,
  initialJobId,
  initialViewStack,
  revealTarget,
  actions,
  archivedSource,
  detailOwner,
}: PipelineExecutionDetailModalProps): JSX.Element {
  const titleId = `${useId()}-pipeline-execution-detail-title`;
  const [title, setTitle] = useState('Workflow run');
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const navigationRef = useRef({ mounted: false, revealTarget });
  navigationRef.current.revealTarget = revealTarget;
  useLayoutEffect(() => {
    const navigation = navigationRef.current;
    navigation.mounted = true;
    return (): void => {
      navigation.mounted = false;
    };
  }, []);

  const handleNavigatedAway = useCallback(
    (destination: PipelineDetailDestination): void => {
      if (
        !navigationRef.current.mounted ||
        navigationRef.current.revealTarget !== revealTarget ||
        destination === 'report-chat'
      )
        return;
      if (
        actions === undefined &&
        (destination === 'report' || destination === 'pipeline-follow-up')
      ) {
        return;
      }
      onCloseRef.current();
    },
    [actions, revealTarget],
  );

  return (
    <DialogModal
      variant="page"
      onClose={onClose}
      titleId={titleId}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <PipelineIcon size="sm" className="shrink-0 fg-secondary" />
          <span className="truncate">{title}</span>
        </span>
      }
      inset="flush"
      scrollableBody={false}
    >
      <PipelineExecutionDetail
        executionId={executionId}
        owner={detailOwner}
        initialTarget={{ viewStack: initialViewStack, jobId: initialJobId }}
        revealTarget={revealTarget}
        archivedSource={archivedSource}
        actions={actions}
        onNavigatedAway={handleNavigatedAway}
        uiStateKey={
          archivedSource === undefined
            ? PIPELINE_DETAIL_MODAL_UI_STATE_KEY
            : undefined
        }
        renderHeader={({ title: shownTitle }) => (
          <ReportTitle title={shownTitle} onTitle={setTitle} />
        )}
      />
    </DialogModal>
  );
}
