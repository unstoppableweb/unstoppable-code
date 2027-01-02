import {
  useCallback,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ActionMenuRowStyle,
  Button,
  MenuItem,
  MenuItemIcon,
  MenuItemTrailing,
  Menu,
  PipelineDispatchedTime,
  PlanReviewStatusBadge,
  PlanStatusNote,
  SettingsSelect,
  Surface,
} from '@canopy/ui-shared/components';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import { PipelineIcon } from '@canopy/ui-shared/icons';
import { implementPlanActionLabel } from '@canopy/ui-shared/lib';
import { ChevronDownMediumIcon as AppCatalogChevronDownMediumIcon } from '@canopy/ui-shared/icons/AppIcons';
import { PlanReadyPipelineModal } from '@/components/chat/PlanReadyPipelineModal';
import type {
  PlanFollowUpActions,
  PlanLinkedExecution,
} from '@/components/plan-explore/usePlanFollowUpActions';
import { PlanActionControls } from '@/components/shared/PlanActionControls';
import { SharePlanModal } from '@/components/shared/SharePlanModal';
import { usePlanShareButtonState } from '@/components/shared/plan-share-access';
import { getPlanSourceLabel } from '@/lib/providerLabels';
import {
  planExecuteAvailability,
  usePlanImplementationState,
  type PlanStatusNoteTarget,
} from '@/components/plan-explore/usePlanImplementationState';

export interface PlanViewHeaderProps {
  plan: TrackedPlanData;
  actions: PlanFollowUpActions;
  viewedRevision: number | null;
  onViewedRevisionChange: (revision: number | null) => void;
  readOnly: boolean;
  testIdPrefix: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  responsive?: boolean;
  onOpenExecution: (executionId: string) => void;
  onOpenChat?: (chatId: string) => void;
}

interface LinkedExecutionsMenuProps {
  executions: readonly PlanLinkedExecution[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenExecution: (executionId: string) => void;
  testId: string;
}

function LinkedExecutionsMenu({
  executions,
  open,
  onOpenChange,
  onOpenExecution,
  testId,
}: LinkedExecutionsMenuProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div className="relative shrink-0">
      <Button
        size="compact"
        ref={triggerRef}
        data-testid={testId}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(): void => onOpenChange(!open)}
      >
        <PipelineIcon size="sm" className="shrink-0" />
        {executions.length} linked
        <AppCatalogChevronDownMediumIcon
          size="sm"
          className={`transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </Button>
      <Menu
        open={open}
        onOpenChange={onOpenChange}
        anchorRef={triggerRef}
        placement="bottom-left"
        data-testid={`${testId}-menu`}
        className="min-w-50 max-w-96"
      >
        <ActionMenuRowStyle>
          {executions.map((execution, index) => (
            <MenuItem
              key={execution.id}
              onClick={(): void => onOpenExecution(execution.id)}
            >
              <MenuItemIcon>
                {index === 0 ? <PipelineIcon /> : null}
              </MenuItemIcon>
              <span className="min-w-0 truncate">{execution.label}</span>
              <MenuItemTrailing className="flex items-center">
                {execution.status}
                <PipelineDispatchedTime
                  startedAt={execution.startedAt}
                  variant="menu"
                />
              </MenuItemTrailing>
            </MenuItem>
          ))}
        </ActionMenuRowStyle>
      </Menu>
    </div>
  );
}

interface RevisionSelectProps {
  plan: TrackedPlanData;
  viewedRevision: number | null;
  onChange: (revision: number | null) => void;
  testId: string;
}

function RevisionSelect({
  plan,
  viewedRevision,
  onChange,
  testId,
}: RevisionSelectProps): JSX.Element {
  return (
    <SettingsSelect
      width="fit"
      data-testid={testId}
      aria-label="Plan revision"
      value={viewedRevision === null ? 'latest' : String(viewedRevision)}
      onValueChange={(value): void => {
        onChange(value === 'latest' ? null : Number(value));
      }}
      options={[
        { value: 'latest', label: 'Latest' },
        ...plan.revisions
          .slice()
          .reverse()
          .map((revision) => ({
            value: String(revision.revisionNumber),
            label: `Revision ${revision.revisionNumber}`,
          })),
      ]}
    />
  );
}

interface PlanFollowUpDialogsProps {
  plan: TrackedPlanData;
  actions: PlanFollowUpActions;
  ownerDocument: Document | undefined;
  shareAnchorRef?: RefObject<HTMLButtonElement | null>;
}

function PlanFollowUpDialogs({
  plan,
  actions,
  ownerDocument,
  shareAnchorRef,
}: PlanFollowUpDialogsProps): JSX.Element {
  return (
    <>
      {actions.pipelineModalOpen && (
        <PlanReadyPipelineModal
          projectId={plan.projectId}
          worktreeId={plan.worktreeId}
          onClose={actions.closePipelineModal}
          onRun={actions.runPipeline}
          isRunning={actions.pipelineRunning}
          runError={actions.pipelineRunError}
          ownerDocument={ownerDocument}
        />
      )}
      {actions.shareModalOpen && (
        <SharePlanModal
          planId={plan.id}
          planTitle={plan.title}
          existingShare={plan.share}
          onClose={actions.closeShareModal}
          onShare={actions.submitShare}
          onUnshare={actions.submitUnshare}
          {...(shareAnchorRef === undefined
            ? {}
            : { anchorRef: shareAnchorRef })}
        />
      )}
      {actions.shareGateModal}
    </>
  );
}

export function PlanViewHeader({
  plan,
  actions,
  viewedRevision,
  onViewedRevisionChange,
  readOnly,
  testIdPrefix,
  leading,
  trailing,
  responsive = false,
  onOpenExecution,
  onOpenChat,
}: PlanViewHeaderProps): JSX.Element {
  const [ownerDocument, setOwnerDocument] = useState<Document | undefined>();
  const shareState = usePlanShareButtonState(plan.share);
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const rowRef = useCallback((node: HTMLElement | null): void => {
    if (node) {
      setOwnerDocument(node.ownerDocument);
    }
  }, []);
  const { setExecutionsOpen } = actions;
  const openExecution = useCallback(
    (executionId: string): void => {
      setExecutionsOpen(false);
      onOpenExecution(executionId);
    },
    [onOpenExecution, setExecutionsOpen],
  );
  const reviewedRevisionNumber = viewedRevision ?? plan.latestRevisionNumber;
  const isPinnedRevision = viewedRevision !== null;
  const implementation = usePlanImplementationState(plan);
  const openNoteTarget = (target: PlanStatusNoteTarget): void => {
    if (target.kind === 'run') {
      openExecution(target.executionId);
    } else {
      onOpenChat?.(target.chatId);
    }
  };
  const notes = readOnly
    ? []
    : implementation.notes.filter(
        (note) => note.target.kind === 'run' || onOpenChat !== undefined,
      );
  const openTarget = implementation.openTarget;
  const canOpen =
    openTarget !== undefined &&
    (openTarget.kind === 'run' || onOpenChat !== undefined);

  return (
    <>
      <Surface
        variant="section"
        boundary="bottom"
        dragRegion={false}
        padding="section-default"
        ref={rowRef}
      >
        <div
          className={
            responsive
              ? 'flex flex-wrap items-center gap-x-3 gap-y-2'
              : 'flex items-center gap-3'
          }
        >
          {leading}
          <PlanReviewStatusBadge
            status={implementation.status}
            data-testid={`${testIdPrefix}-status-badge`}
          />
          {notes.map((note) => (
            <PlanStatusNote
              key={`${note.target.kind}-${note.target.kind === 'run' ? note.target.executionId : note.target.chatId}-${note.text ?? ''}`}
              text={note.text}
              className="shrink-0"
              data-testid={`${testIdPrefix}-status-note${note.text ? '-outcome' : ''}`}
              link={{
                label: note.linkLabel,
                onSelect: (): void => openNoteTarget(note.target),
                'data-testid': `${testIdPrefix}-status-note-${note.target.kind}${note.text ? '-outcome' : ''}`,
              }}
            />
          ))}
          <span
            className={
              responsive
                ? 'min-w-0 max-w-fit grow basis-24 truncate text-xs fg-secondary'
                : 'shrink-0 text-xs fg-secondary'
            }
          >
            {getPlanSourceLabel(plan.source)} • Revision{' '}
            {reviewedRevisionNumber}
          </span>

          <RevisionSelect
            plan={plan}
            viewedRevision={viewedRevision}
            onChange={onViewedRevisionChange}
            testId={`${testIdPrefix}-revision-select`}
          />

          {!readOnly && actions.linkedExecutions.length > 0 && (
            <LinkedExecutionsMenu
              executions={actions.linkedExecutions}
              open={actions.executionsOpen}
              onOpenChange={setExecutionsOpen}
              onOpenExecution={openExecution}
              testId={`${testIdPrefix}-executions`}
            />
          )}

          <div
            className={
              responsive
                ? 'flex min-w-0 grow flex-wrap-reverse items-center justify-end gap-2'
                : 'flex flex-1 items-center justify-end gap-2'
            }
          >
            {!readOnly && (
              <PlanActionControls
                showExplore={false}
                dataTestIdPrefix={testIdPrefix}
                planContent={plan.content}
                {...planExecuteAvailability(
                  plan,
                  implementation,
                  isPinnedRevision,
                )}
                executeEmphasis={implementation.status.executeEmphasis}
                primaryAction={
                  canOpen ? implementation.status.primaryAction : 'execute'
                }
                openVenue={openTarget?.kind === 'run' ? 'pipeline' : 'chat'}
                onOpen={
                  openTarget
                    ? (): void => openNoteTarget(openTarget)
                    : undefined
                }
                onExplore={(): void => {}}
                implementLabel={implementPlanActionLabel(
                  plan.latestRevisionNumber,
                )}
                onImplement={actions.implement}
                onPipeline={actions.openPipelineModal}
                onShare={
                  actions.shareEnabled
                    ? actions.shareModalOpen
                      ? actions.closeShareModal
                      : actions.requestShare
                    : undefined
                }
                shareState={shareState}
                shareButtonRef={shareButtonRef}
                shareExpanded={actions.shareModalOpen}
                shareBusy={actions.sharing}
                shareDisabled={isPinnedRevision}
                shareTitle={
                  isPinnedRevision
                    ? 'Switch to Latest to share this plan.'
                    : undefined
                }
              />
            )}
          </div>
          {trailing}
        </div>
      </Surface>

      {!readOnly && (
        <PlanFollowUpDialogs
          plan={plan}
          actions={actions}
          ownerDocument={ownerDocument}
          shareAnchorRef={shareButtonRef}
        />
      )}
    </>
  );
}
