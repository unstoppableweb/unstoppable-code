'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  AppError,
  AppErrorDisplayPolicy,
} from '@canopy/protocol/app-errors';
import {
  Button,
  DialogModal,
  EmptyState,
  ErrorBanner,
  Notice,
  SegmentedControl,
  type NoticeIntent,
  type SegmentedControlOption,
} from '@canopy/ui-shared/components';
import { RefreshSpinnerIcon } from '@canopy/ui-shared/icons';
import { Tooltip } from '@canopy/ui-shared';
import {
  WorkspaceMultiSelectPicker,
  type WorkspacePickerOption,
} from './WorkspaceMultiSelectPicker';

export type AddRepositoryPickerMode = 'new-worktrees' | 'existing-worktrees';

export interface AddRepositoryExistingWorktrees {
  readonly loading: boolean;
  readonly content: ReactNode;
  readonly canSubmit: boolean;
  readonly onSubmit: () => void;
  readonly onRefresh: () => void;
}

export interface AddRepositorySavedAttempt {
  readonly intent: NoticeIntent;
  readonly title: string;
  readonly message: string;
  readonly onResume?: () => void;
  readonly resuming: boolean;
  readonly onCancel?: () => void;
  readonly cancelling: boolean;
}

export interface AddRepositoryDialogProps<
  TOption extends WorkspacePickerOption,
> {
  readonly onClose: () => void;
  readonly pickerMode: AddRepositoryPickerMode;
  readonly onPickerModeChange: (mode: AddRepositoryPickerMode) => void;
  readonly newWorktreesDescription: ReactNode;
  readonly workspaceOptions: readonly TOption[];
  readonly loadingOptions: boolean;
  readonly onRefreshOptions: () => void;
  readonly selectedWorkspaceIds: readonly string[];
  readonly onSelectedWorkspaceIdsChange: (ids: string[]) => void;
  readonly renderOptionIcon?: (option: TOption) => ReactNode;
  readonly onCombine: () => void;
  readonly existingWorktrees?: AddRepositoryExistingWorktrees;
  readonly selectionAccessory?: ReactNode;
  readonly notices?: ReactNode;
  readonly submitBlocked?: boolean;
  readonly savedAttempt?: AddRepositorySavedAttempt;
  readonly submitting: boolean;
  readonly errorMessage: string | AppError | null;
  readonly errorDetails?: string;
  readonly onErrorRetry?: () => void;
  readonly errorDisplayPolicy?: AppErrorDisplayPolicy;
  readonly renderErrorReportAction?: (error: AppError) => ReactNode;
  readonly dismissLabel?: string;
  readonly dismissWhileSubmitting?: boolean;
}

const PICKER_MODE_OPTIONS: readonly SegmentedControlOption<AddRepositoryPickerMode>[] =
  [
    {
      value: 'new-worktrees',
      label: 'New worktrees',
      dataTestId: 'add-repo-to-worktree-modal-pill-new',
    },
    {
      value: 'existing-worktrees',
      label: 'Existing worktrees',
      dataTestId: 'add-repo-to-worktree-modal-pill-existing',
    },
  ];

export function AddRepositoryDialog<TOption extends WorkspacePickerOption>({
  onClose,
  pickerMode,
  onPickerModeChange,
  newWorktreesDescription,
  workspaceOptions,
  loadingOptions,
  onRefreshOptions,
  selectedWorkspaceIds,
  onSelectedWorkspaceIdsChange,
  renderOptionIcon,
  onCombine,
  existingWorktrees,
  selectionAccessory,
  notices,
  submitBlocked = false,
  savedAttempt,
  submitting,
  errorMessage,
  errorDetails,
  onErrorRetry,
  errorDisplayPolicy,
  renderErrorReportAction,
  dismissLabel = 'Cancel',
  dismissWhileSubmitting = false,
}: AddRepositoryDialogProps<TOption>): JSX.Element {
  const [searchQuery, setSearchQuery] = useState('');
  const resumeRef = useRef<HTMLButtonElement | null>(null);
  const cancelAttemptRef = useRef<HTMLButtonElement | null>(null);
  const dismissRef = useRef<HTMLButtonElement | null>(null);
  const attemptNoticeRef = useRef<HTMLDivElement | null>(null);
  const showsAttempt = savedAttempt !== undefined;
  useEffect(() => {
    if (!showsAttempt) return;
    const action = [
      resumeRef.current,
      cancelAttemptRef.current,
      dismissRef.current,
    ].find((button) => button !== null && !button.disabled);
    (action ?? attemptNoticeRef.current)?.focus();
  }, [showsAttempt]);
  const existingMode =
    pickerMode === 'existing-worktrees' && existingWorktrees !== undefined;

  const handleToggleWorkspace = useCallback(
    (workspaceId: string): void => {
      onSelectedWorkspaceIdsChange(
        selectedWorkspaceIds.includes(workspaceId)
          ? selectedWorkspaceIds.filter((id) => id !== workspaceId)
          : [...selectedWorkspaceIds, workspaceId],
      );
    },
    [onSelectedWorkspaceIdsChange, selectedWorkspaceIds],
  );

  const handleRefresh = (): void => {
    if (existingMode) {
      existingWorktrees.onRefresh();
      return;
    }
    onRefreshOptions();
  };

  const refreshing = existingMode ? existingWorktrees.loading : loadingOptions;
  const hasSelection = existingMode
    ? existingWorktrees.canSubmit
    : selectedWorkspaceIds.length > 0;
  const dismissLocked = submitting && !dismissWhileSubmitting;
  const submitDisabled =
    submitting ||
    submitBlocked ||
    (existingMode
      ? existingWorktrees.loading || !existingWorktrees.canSubmit
      : loadingOptions ||
        workspaceOptions.length === 0 ||
        selectedWorkspaceIds.length === 0);

  return (
    <DialogModal
      onClose={onClose}
      title="Add project"
      titleId="add-repo-to-worktree-title"
      maxWidth="xl"
      dataTestId="add-repo-to-worktree-modal"
      closeOnBackdrop={!dismissLocked}
      closeButtonDisabled={dismissLocked}
      footer={
        <>
          <Button
            size="compact"
            onClick={onClose}
            disabled={dismissLocked}
            data-testid="add-repo-to-worktree-modal-cancel"
            ref={dismissRef}
          >
            {dismissLabel}
          </Button>
          {savedAttempt?.onCancel ? (
            <Button
              size="compact"
              onClick={savedAttempt.onCancel}
              disabled={savedAttempt.cancelling}
              data-testid="add-repo-to-worktree-modal-cancel-attempt"
              ref={cancelAttemptRef}
            >
              {savedAttempt.cancelling ? 'Cancelling…' : 'Cancel combining'}
            </Button>
          ) : null}
          {savedAttempt?.onResume ? (
            <Button
              variant="primary"
              size="compact"
              onClick={savedAttempt.onResume}
              disabled={savedAttempt.resuming || savedAttempt.cancelling}
              data-testid="add-repo-to-worktree-modal-resume"
              ref={resumeRef}
            >
              {savedAttempt.resuming ? 'Combining…' : 'Resume'}
            </Button>
          ) : null}
          {savedAttempt ? null : (
            <Button
              variant="primary"
              size="compact"
              onClick={existingMode ? existingWorktrees.onSubmit : onCombine}
              disabled={submitDisabled}
              data-testid="add-repo-to-worktree-modal-submit"
            >
              {existingMode
                ? submitting
                  ? 'Joining…'
                  : 'Join worktree'
                : submitting
                  ? 'Combining…'
                  : 'Combine'}
            </Button>
          )}
        </>
      }
    >
      <fieldset
        disabled={submitting}
        className="flex min-w-0 flex-col gap-4 text-s"
      >
        {savedAttempt ? (
          <Notice
            errorSource="add-repo-to-worktree-modal-saved-attempt"
            intent={savedAttempt.intent}
            title={savedAttempt.title}
            ref={attemptNoticeRef}
            tabIndex={-1}
            data-testid="add-repo-to-worktree-modal-saved-attempt"
          >
            {savedAttempt.message}
          </Notice>
        ) : null}
        {savedAttempt ? null : (
          <div
            className={`flex items-center gap-2 ${
              existingWorktrees ? 'justify-between' : 'justify-end'
            }`}
          >
            {existingWorktrees ? (
              <SegmentedControl<AddRepositoryPickerMode>
                label="Worktrees to add"
                value={pickerMode}
                width="content"
                options={PICKER_MODE_OPTIONS}
                onChange={onPickerModeChange}
              />
            ) : null}
            <Tooltip label="Refresh">
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                onClick={handleRefresh}
                disabled={refreshing}
                data-testid="add-repo-to-worktree-modal-refresh"
                aria-label="Refresh"
              >
                <RefreshSpinnerIcon spinning={refreshing} />
              </Button>
            </Tooltip>
          </div>
        )}

        {savedAttempt ? null : existingMode ? (
          existingWorktrees.content
        ) : (
          <>
            <p className="text-xs fg-secondary">{newWorktreesDescription}</p>

            {!loadingOptions && workspaceOptions.length === 0 ? (
              <EmptyState
                testId="add-repo-to-worktree-modal-empty"
                title="No eligible projects"
                subtitle="Add a project with at least one repo that is not already here."
              />
            ) : (
              <WorkspaceMultiSelectPicker
                options={workspaceOptions}
                selectedWorkspaceIds={selectedWorkspaceIds}
                onToggleWorkspace={handleToggleWorkspace}
                searchQuery={searchQuery}
                onSearchQueryChange={setSearchQuery}
                testIdPrefix="add-repo-to-worktree-modal"
                listHeight="viewport"
                renderOptionIcon={renderOptionIcon}
                loading={loadingOptions}
                loadingSlowNote="Still loading projects…"
              />
            )}
          </>
        )}

        {!savedAttempt && hasSelection ? selectionAccessory : null}
        {notices}

        <ErrorBanner
          errorSource="add-repo-to-worktree-modal-error"
          className=""
          error={errorMessage}
          blockMessageFromReplay
          testId="add-repo-to-worktree-modal-error"
          {...(errorDetails === undefined ? {} : { details: errorDetails })}
          {...(onErrorRetry ? { onRetry: onErrorRetry } : {})}
          {...(errorDisplayPolicy ? { displayPolicy: errorDisplayPolicy } : {})}
          {...(renderErrorReportAction
            ? { reportAction: renderErrorReportAction }
            : {})}
        />
      </fieldset>
    </DialogModal>
  );
}
