import type { JSX, ReactNode } from 'react';
import { Surface, Button } from '@canopy/ui-shared/components';

export interface ShareFooterSecondaryAction {
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly testId: string;
}

export interface ShareFooterDestructiveAction extends ShareFooterSecondaryAction {
  readonly busy?: boolean;
}

interface ShareFooterProps {
  onCancel: () => void;
  showCancel?: boolean;
  cancelLabel?: string;
  cancelDisabled?: boolean;
  cancelTestId?: string;
  showPrimary: boolean;
  onSubmit: () => void;
  submitLabel: string;
  submitDisabled?: boolean;
  loading?: boolean;
  loadingLabel?: string;
  secondaryAction?: ShareFooterSecondaryAction;
  leading?: ReactNode;
  destructiveAction?: ShareFooterDestructiveAction;
  testIdPrefix: string;
  submitTestId?: string;
}

export function ShareFooter({
  onCancel,
  showCancel = true,
  cancelLabel = 'Cancel',
  cancelDisabled = false,
  cancelTestId,
  showPrimary,
  onSubmit,
  submitLabel,
  submitDisabled = false,
  loading = false,
  loadingLabel,
  secondaryAction: secondary,
  leading,
  destructiveAction: destructive,
  testIdPrefix,
  submitTestId,
}: ShareFooterProps): JSX.Element {
  const destructiveBusy = destructive?.busy === true;
  return (
    <Surface variant="section" boundary="top">
      <div
        className="flex items-center gap-2 px-6 py-3"
        data-testid={`${testIdPrefix}-footer`}
      >
        <div className="flex min-w-0 flex-1 items-center">
          {destructive ? (
            <Button
              type="button"
              variant="ghost-destructive"
              size="compact"
              data-testid={destructive.testId}
              onClick={destructive.onClick}
              disabled={destructive.disabled === true || loading}
              aria-busy={destructiveBusy}
            >
              {destructive.label}
            </Button>
          ) : (
            leading
          )}
        </div>
        {destructive && leading}
        {showCancel && (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            data-testid={cancelTestId}
            onClick={onCancel}
            disabled={cancelDisabled || loading || destructiveBusy}
          >
            {cancelLabel}
          </Button>
        )}
        {secondary && (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            data-testid={secondary.testId}
            onClick={secondary.onClick}
            disabled={secondary.disabled === true || loading}
          >
            {secondary.label}
          </Button>
        )}
        {showPrimary && (
          <Button
            variant="primary"
            size="compact"
            data-testid={submitTestId ?? `${testIdPrefix}-submit`}
            onClick={onSubmit}
            disabled={submitDisabled}
            loading={loading}
            {...(loadingLabel !== undefined ? { loadingLabel } : {})}
            spinnerTestId={`${testIdPrefix}-submit-spinner`}
          >
            {submitLabel}
          </Button>
        )}
      </div>
    </Surface>
  );
}
