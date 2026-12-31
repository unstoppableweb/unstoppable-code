import type { JSX } from 'react';
import { Button } from '../primitives/Button';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import {
  AI_CREDITS_HANDOFF_COPY,
  AI_CREDITS_REOPEN_BILLING_LABEL,
  aiCreditsHandoffSentence,
} from './creditsPromptCopy';

export type AiCreditsCheckFeedbackKind = 'uncovered' | 'check-failed';

export const AI_CREDITS_CHECK_UNCOVERED_COPY = aiCreditsHandoffSentence(
  AI_CREDITS_HANDOFF_COPY.uncovered,
);
export const AI_CREDITS_CHECK_FAILED_COPY = aiCreditsHandoffSentence(
  AI_CREDITS_HANDOFF_COPY.checkFailed,
);

export interface AiCreditsCheckFeedbackProps {
  readonly kind: AiCreditsCheckFeedbackKind;
  readonly onReopenBilling?: () => void;
  readonly reopenPending?: boolean;
  readonly reopenDisabled?: boolean;
  readonly dataTestId?: string;
}

export function AiCreditsCheckFeedback({
  kind,
  onReopenBilling,
  reopenPending = false,
  reopenDisabled = false,
  dataTestId = 'ai-credits-check-feedback',
}: AiCreditsCheckFeedbackProps): JSX.Element {
  const showReopen = kind === 'uncovered' && onReopenBilling !== undefined;
  return (
    <span
      data-testid={dataTestId}
      data-feedback-kind={kind}
      className={`text-2xs leading-snug ${
        kind === 'uncovered' ? 'fg-secondary' : 'fg-warning'
      }`}
    >
      {kind === 'uncovered'
        ? AI_CREDITS_CHECK_UNCOVERED_COPY
        : AI_CREDITS_CHECK_FAILED_COPY}
      {showReopen ? (
        <>
          {' '}
          <Button
            variant="link"
            data-testid={`${dataTestId}-reopen-billing`}
            disabled={reopenPending || reopenDisabled}
            aria-busy={reopenPending}
            onMouseDown={(e): void => e.preventDefault()}
            onClick={onReopenBilling}
          >
            <span className="inline-flex items-center gap-1">
              {reopenPending && (
                <LoadingSpinner
                  dataTestId={`${dataTestId}-reopen-billing-spinner`}
                  decorative
                />
              )}
              {AI_CREDITS_REOPEN_BILLING_LABEL}
            </span>
          </Button>
        </>
      ) : null}
    </span>
  );
}
