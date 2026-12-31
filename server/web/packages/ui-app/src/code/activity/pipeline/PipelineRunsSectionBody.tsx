'use client';

import { useEffect, useRef, type JSX, type ReactNode } from 'react';
import { OverlayScrollArea } from '@canopy/ui-shared';
import { Disclosure, useInActivityCard } from '@canopy/ui-shared/components';
import { PipelineRunsCardBody } from './PipelineRunsCardBody';
import {
  FailedPendingExecutionCard,
  FailedQueuedHookPipelineCard,
  PendingExecutionCard,
  QueuedHookPipelineCard,
  type FailedPendingExecutionCardEntry,
  type FailedQueuedPipelineCardEntry,
  type PendingExecutionCardEntry,
  type QueuedPipelineCardEntry,
} from './PipelineQueuedCards';
import {
  PipelineRunTreeRow,
  type PipelineRunSummary,
  type PipelineRunTreeRowProps,
} from './PipelineRunRows';
import { type ExecutionTreeNode } from '@canopy/ui-shared/lib';

const NO_QUEUE_ENTRIES: readonly never[] = [];

function noop(): void {}

export interface PipelineRunsSectionBodyProps {
  readonly layout: 'card' | 'frameless';
  readonly actionFeedback?: ReactNode;
  readonly queuedExecutions?: readonly QueuedPipelineCardEntry[];
  readonly failedQueuedExecutions?: readonly FailedQueuedPipelineCardEntry[];
  readonly pendingExecutions?: readonly PendingExecutionCardEntry[];
  readonly failedPendingExecutions?: readonly FailedPendingExecutionCardEntry[];
  readonly visibleRoots: readonly ExecutionTreeNode<PipelineRunSummary>[];
  readonly hiddenRoots: readonly ExecutionTreeNode<PipelineRunSummary>[];
  readonly hiddenExpanded: boolean;
  readonly onHiddenExpandedChange: (expanded: boolean) => void;
  readonly onCancelQueuedExecution?: (queueId: string) => void;
  readonly onDismissFailedQueuedExecution?: (queueId: string) => void;
  readonly onCancelPendingExecution?: (localId: string) => void;
  readonly onDismissFailedPendingExecution?: (localId: string) => void;
  readonly onRetryFailedPendingExecution?: (localId: string) => void;
  readonly runRowProps: Omit<PipelineRunTreeRowProps, 'node'>;
}

export function PipelineRunsSectionBody(
  props: PipelineRunsSectionBodyProps,
): JSX.Element | null {
  return useInActivityCard() ? (
    <PipelineRunsCardBody {...props} />
  ) : (
    <PipelineRunsStackBody {...props} />
  );
}

function PipelineRunsStackBody({
  layout,
  actionFeedback,
  queuedExecutions = NO_QUEUE_ENTRIES,
  failedQueuedExecutions = NO_QUEUE_ENTRIES,
  pendingExecutions = NO_QUEUE_ENTRIES,
  failedPendingExecutions = NO_QUEUE_ENTRIES,
  visibleRoots,
  hiddenRoots,
  hiddenExpanded,
  onHiddenExpandedChange,
  onCancelQueuedExecution,
  onDismissFailedQueuedExecution,
  onCancelPendingExecution,
  onDismissFailedPendingExecution,
  onRetryFailedPendingExecution,
  runRowProps,
}: PipelineRunsSectionBodyProps): JSX.Element | null {
  const frameless = layout === 'frameless';
  const bodyRef = useRef<HTMLDivElement>(null);
  const dismissedToggleRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<{ id: string; hidden: boolean } | null>(null);
  const onToggleHidden = runRowProps.onToggleHidden;
  const toggleHidden =
    onToggleHidden === undefined
      ? undefined
      : (id: string, hidden: boolean): void => {
          pendingFocus.current = { id, hidden };
          onToggleHidden(id, hidden);
        };
  useEffect(() => {
    const pending = pendingFocus.current;
    if (pending === null) return;
    const landed = (pending.hidden ? hiddenRoots : visibleRoots).some(
      (node) => node.summary.id === pending.id,
    );
    if (!landed) return;
    pendingFocus.current = null;
    const card = bodyRef.current?.querySelector<HTMLElement>(
      `[data-run-id="${CSS.escape(pending.id)}"]`,
    );
    const toggle =
      dismissedToggleRef.current?.querySelector<HTMLElement>('[aria-expanded]');
    (card ?? toggle)?.focus();
  }, [hiddenRoots, visibleRoots]);
  const rowProps = { ...runRowProps, onToggleHidden: toggleHidden };
  const primaryRowCount =
    queuedExecutions.length +
    failedQueuedExecutions.length +
    pendingExecutions.length +
    failedPendingExecutions.length +
    visibleRoots.length;

  if (primaryRowCount === 0 && hiddenRoots.length === 0 && !actionFeedback) {
    return null;
  }

  return (
    <div
      ref={bodyRef}
      className={
        frameless
          ? 'focus-rings-inset flex min-h-0 flex-1 flex-col gap-2'
          : 'focus-rings-inset flex flex-col gap-2'
      }
    >
      {actionFeedback}
      {primaryRowCount > 0 && (
        <OverlayScrollArea
          viewportProps={{ 'data-testid': 'pipeline-runs-primary-list' }}
          viewportClassName="overflow-x-hidden"
          railClassName="-right-3"
          contentClassName="min-w-0 flex flex-col gap-2"
          className={frameless ? 'min-h-0 flex-1' : 'max-h-76'}
        >
          {queuedExecutions.length > 0 && (
            <div className="flex flex-col gap-2">
              {queuedExecutions.map((entry) => (
                <QueuedHookPipelineCard
                  key={entry.queueId}
                  entry={entry}
                  onCancel={onCancelQueuedExecution ?? noop}
                />
              ))}
            </div>
          )}
          {failedQueuedExecutions.length > 0 && (
            <div className="flex flex-col gap-2">
              {failedQueuedExecutions.map((entry) => (
                <FailedQueuedHookPipelineCard
                  key={entry.queueId}
                  entry={entry}
                  onDismiss={onDismissFailedQueuedExecution ?? noop}
                />
              ))}
            </div>
          )}
          {pendingExecutions.length > 0 && (
            <div className="flex flex-col gap-2">
              {pendingExecutions.map((entry) => (
                <PendingExecutionCard
                  key={entry.localId}
                  entry={entry}
                  onCancel={onCancelPendingExecution ?? noop}
                />
              ))}
            </div>
          )}
          {failedPendingExecutions.length > 0 && (
            <div className="flex flex-col gap-2">
              {failedPendingExecutions.map((entry) => (
                <FailedPendingExecutionCard
                  key={entry.localId}
                  entry={entry}
                  onDismiss={onDismissFailedPendingExecution ?? noop}
                  onRetry={onRetryFailedPendingExecution}
                />
              ))}
            </div>
          )}
          {visibleRoots.map((node) => (
            <PipelineRunTreeRow
              key={node.summary.id}
              node={node}
              {...rowProps}
            />
          ))}
        </OverlayScrollArea>
      )}

      {hiddenRoots.length > 0 && (
        <div ref={dismissedToggleRef} className="contents">
          <Disclosure
            label={`Dismissed (${hiddenRoots.length})`}
            open={hiddenExpanded}
            onOpenChange={onHiddenExpandedChange}
            dataTestId="pipeline-hidden"
            {...(frameless ? { className: 'shrink-0' } : {})}
          >
            <OverlayScrollArea
              viewportProps={{
                'data-testid': 'pipeline-hidden-viewport',
                onScroll: (event) => {
                  const viewport = event.currentTarget;
                  const maskImage =
                    viewport.scrollTop > 0
                      ? 'linear-gradient(to bottom, transparent, black 12px)'
                      : 'none';
                  if (viewport.style.maskImage !== maskImage)
                    viewport.style.maskImage = maskImage;
                },
              }}
              viewportClassName="overflow-x-hidden"
              railClassName="-right-3"
              contentClassName="min-w-0 flex flex-col gap-2"
              className={frameless ? 'max-h-60' : 'max-h-76'}
            >
              {hiddenRoots.map((node) => (
                <PipelineRunTreeRow
                  key={node.summary.id}
                  node={node}
                  {...rowProps}
                />
              ))}
            </OverlayScrollArea>
          </Disclosure>
        </div>
      )}
    </div>
  );
}
