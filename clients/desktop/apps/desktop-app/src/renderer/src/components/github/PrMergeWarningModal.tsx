import { memo, useCallback, type JSX } from 'react';
import { PrMergeWarningDialog } from '@canopy/ui-app/pull-requests';

interface PrMergeWarningModalProps {
  unresolvedReviewThreadCount?: number;
  prUrl: string;
  isSubmitting: boolean;
  isTriaging: boolean;
  onConfirm: () => void;
  onTriageReviewComments: () => void;
  onClose: () => void;
}

export const PrMergeWarningModal = memo(function PrMergeWarningModal({
  unresolvedReviewThreadCount,
  prUrl,
  isSubmitting,
  isTriaging,
  onConfirm,
  onTriageReviewComments,
  onClose,
}: PrMergeWarningModalProps): JSX.Element {
  const handleOpenPr = useCallback((): void => {
    void window.api.browser.openLink({ url: prUrl });
  }, [prUrl]);

  return (
    <PrMergeWarningDialog
      {...(unresolvedReviewThreadCount === undefined
        ? {}
        : { unresolvedReviewThreadCount })}
      prUrl={prUrl}
      isSubmitting={isSubmitting}
      isTriaging={isTriaging}
      onConfirm={onConfirm}
      onTriageReviewComments={onTriageReviewComments}
      onOpenPr={handleOpenPr}
      onClose={onClose}
    />
  );
});
