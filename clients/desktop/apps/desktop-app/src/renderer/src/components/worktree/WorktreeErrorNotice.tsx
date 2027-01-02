import { useEffect, useState, type JSX } from 'react';
import {
  NotificationDetailsDialog,
  summarizeCommandFailure,
} from '@canopy/ui-shared';
import { inlineFailureText } from '@/lib/inline-app-error';
import {
  showsRawErrorDetail,
  type AppErrorCode,
} from '@canopy/protocol/app-errors';
import {
  presentRendererAppError,
  rendererAppErrorDisplayPolicy,
} from '@/lib/renderer-app-error';
import { useProjectsStore } from '@/stores/projectsStore';
import { pinToast, unpinToast } from '@/stores/toastStore';

const TOAST_ID = 'worktree-error';

const QUIET_WORKTREE_ERROR_CODES: ReadonlySet<AppErrorCode> =
  new Set<AppErrorCode>([
    'external.bot_work_limit',
    'external.bot_work_limit_unreadable',
  ]);

export function WorktreeErrorNotice(): JSX.Element | null {
  const worktreeError = useProjectsStore((state) => state.worktreeError);
  const clearWorktreeError = useProjectsStore(
    (state) => state.clearWorktreeError,
  );
  const [openDetails, setOpenDetails] = useState<string | null>(null);

  const message = inlineFailureText(worktreeError) ?? '';
  const details = worktreeError?.details;
  const { truncated } = summarizeCommandFailure(details ?? message);
  const canShowDetails =
    truncated && showsRawErrorDetail(rendererAppErrorDisplayPolicy);
  const fullText = details ?? message;
  const copy =
    worktreeError === null || typeof worktreeError.error === 'string'
      ? null
      : presentRendererAppError(worktreeError.error).copy;
  const title = copy?.description ? copy.title : undefined;
  const cardMessage = copy?.description ?? message;

  const quiet =
    worktreeError !== null &&
    typeof worktreeError.error !== 'string' &&
    QUIET_WORKTREE_ERROR_CODES.has(worktreeError.error.code);

  useEffect(() => {
    if (worktreeError === null || message === '' || quiet) {
      unpinToast(TOAST_ID);
      return;
    }
    pinToast({
      id: TOAST_ID,
      type: 'error',
      message: cardMessage,
      testId: 'worktree-error-notice',
      ...(worktreeError.displayErrorCode === undefined
        ? {}
        : { displayErrorCode: worktreeError.displayErrorCode }),
      ...(worktreeError.recordedError === undefined
        ? typeof worktreeError.error === 'string'
          ? {}
          : { reference: worktreeError.error }
        : { reference: worktreeError.recordedError, referenceRecorded: true }),
      meta: {
        ...(title === undefined ? {} : { title }),
        blockMessageFromReplay: true,
        ...(details !== undefined && !canShowDetails
          ? { copyDetails: details }
          : {}),
        ...(canShowDetails
          ? {
              action: {
                label: 'Show details',
                testId: 'worktree-error-details',
                onClick: (): void => setOpenDetails(fullText),
              },
            }
          : {}),
      },
      onDismiss: clearWorktreeError,
    });
  }, [
    worktreeError,
    message,
    quiet,
    title,
    cardMessage,
    details,
    fullText,
    canShowDetails,
    clearWorktreeError,
  ]);

  useEffect(() => (): void => unpinToast(TOAST_ID), []);

  return openDetails === null ? null : (
    <NotificationDetailsDialog
      title="Worktree error"
      titleId="worktree-error-details-title"
      message={openDetails}
      onClose={(): void => setOpenDetails(null)}
      blockFromReplay
      dataTestId="worktree-error-details-dialog"
      trapFocus
    />
  );
}
