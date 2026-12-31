import type { JSX } from 'react';
import { Button } from '../../primitives/Button';
import { CopyDetailsButton } from '../../primitives/CopyDetailsButton';
import { Notice } from '../../primitives/Notice';
import { besideTryAgain } from '../../primitives/StatusBlocks';
import { TRY_AGAIN_LABEL, TRYING_AGAIN_LABEL } from '../../primitives/useRetry';

export interface SettingsRowFailureAction {
  readonly label: string;
  readonly onSelect: () => void;
  readonly busy?: boolean;
  readonly testId?: string;
}

export interface SettingsRowFailure {
  readonly message: string;
  readonly errorSource: string;
  readonly details?: string;
  readonly onRetry?: () => void;
  readonly retrying?: boolean;
  readonly action?: SettingsRowFailureAction;
  readonly testId?: string;
}

export function SettingsRowFailureText({
  failure,
}: {
  readonly failure: SettingsRowFailure;
}): JSX.Element {
  const message = failure.onRetry
    ? besideTryAgain(failure.message)
    : failure.message.trim();
  return (
    <Notice
      shape="row"
      intent="destructive"
      icon={null}
      liveRegionScope="content"
      errorSource={failure.errorSource}
      errorRecordingChokePoint="banner"
      data-testid={failure.testId}
    >
      {message}
    </Notice>
  );
}

export function SettingsRowFailureActions({
  failure,
}: {
  readonly failure: SettingsRowFailure;
}): JSX.Element | null {
  const { action } = failure;
  if (
    failure.details === undefined &&
    failure.onRetry === undefined &&
    action === undefined
  ) {
    return null;
  }
  return (
    <>
      {failure.details === undefined ? null : (
        <CopyDetailsButton details={failure.details} />
      )}
      {action === undefined ? null : (
        <Button
          size="compact"
          variant="secondary"
          onClick={action.onSelect}
          loading={action.busy ?? false}
          data-testid={action.testId}
        >
          {action.label}
        </Button>
      )}
      {failure.onRetry === undefined ? null : failure.retrying === undefined ? (
        <Button size="compact" variant="secondary" onClick={failure.onRetry}>
          {TRY_AGAIN_LABEL}
        </Button>
      ) : (
        <Button
          size="compact"
          variant="secondary"
          onClick={failure.onRetry}
          loading={failure.retrying}
          loadingLabel={TRYING_AGAIN_LABEL}
        >
          {TRY_AGAIN_LABEL}
        </Button>
      )}
    </>
  );
}
