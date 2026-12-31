'use client';

import { TextLink, DialogActionFooter } from '@canopy/ui-shared/components';
import { useCallback, type JSX } from 'react';
import {
  Button,
  DialogModal,
  ThinkingSpinner,
  Tooltip,
} from '@canopy/ui-shared/components';
import { ChatIcon } from '@canopy/ui-shared/icons';

export interface PrMergeWarningDialogProps {
  readonly unresolvedReviewThreadCount?: number;
  readonly prUrl: string;
  readonly isSubmitting: boolean;
  readonly isTriaging?: boolean;
  readonly onConfirm: () => void;
  readonly onTriageReviewComments?: () => void;
  readonly onOpenPr?: () => void;
  readonly onClose: () => void;
}

const TRIAGE_UNAVAILABLE = "Triaging review comments isn't available here yet.";

export function PrMergeWarningDialog({
  unresolvedReviewThreadCount,
  prUrl,
  isSubmitting,
  isTriaging = false,
  onConfirm,
  onTriageReviewComments,
  onOpenPr,
  onClose,
}: PrMergeWarningDialogProps): JSX.Element {
  const handleConfirm = useCallback((): void => {
    if (isSubmitting) return;
    onConfirm();
  }, [isSubmitting, onConfirm]);

  const handleTriage = useCallback((): void => {
    if (isSubmitting || isTriaging) return;
    onTriageReviewComments?.();
  }, [isSubmitting, isTriaging, onTriageReviewComments]);

  const count = unresolvedReviewThreadCount;
  const unresolvedText =
    count === undefined
      ? 'an unknown number of unresolved comments'
      : `${count} unresolved ${count === 1 ? 'comment' : 'comments'}`;
  const reviewPronoun = count === 1 ? 'it' : 'them';

  return (
    <DialogModal
      inset="flush"
      onClose={isSubmitting ? (): void => undefined : onClose}
      title="Unresolved comments"
      maxWidth="md"
      closeOnBackdrop={!isSubmitting}
      dataTestId="pr-merge-warning-modal"
    >
      <div className="flex flex-col gap-3 p-6 text-s fg-primary">
        <p>
          This pull request has{' '}
          <span className="font-medium">{unresolvedText}</span>. You can review{' '}
          {reviewPronoun} before merging, or merge anyway.
        </p>
        {onOpenPr === undefined ? (
          <TextLink
            href={prUrl}
            target="_blank"
            rel="noopener noreferrer"
            size="xs"
            emphasis="medium"
            className="self-start"
          >
            View pull request on GitHub
          </TextLink>
        ) : (
          <span className="self-start text-xs">
            <Button variant="link" onClick={onOpenPr}>
              View pull request on GitHub
            </Button>
          </span>
        )}
        {onTriageReviewComments === undefined ? (
          <Tooltip label={TRIAGE_UNAVAILABLE}>
            <Button
              size="compact"
              aria-disabled="true"
              data-testid="pr-merge-warning-triage"
              className="self-start"
            >
              <ChatIcon size="sm" />
              Triage review comments
            </Button>
          </Tooltip>
        ) : (
          <Button
            size="compact"
            onClick={handleTriage}
            disabled={isSubmitting || isTriaging}
            data-testid="pr-merge-warning-triage"
            className="self-start"
          >
            {isTriaging ? (
              <ThinkingSpinner tone="primary" quiet />
            ) : (
              <ChatIcon size="sm" />
            )}
            {isTriaging ? 'Starting…' : 'Triage review comments'}
          </Button>
        )}
      </div>
      <DialogActionFooter center padding="roomy">
        <Button size="compact" onClick={onClose} disabled={isSubmitting}>
          Cancel
        </Button>
        <Button
          variant="secondary"
          size="compact"
          onClick={handleConfirm}
          disabled={isSubmitting}
          data-testid="pr-merge-warning-confirm"
        >
          {isSubmitting ? 'Merging…' : 'Merge anyway'}
        </Button>
      </DialogActionFooter>
    </DialogModal>
  );
}
