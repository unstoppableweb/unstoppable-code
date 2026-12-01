import type { JSX } from 'react';
import { Button } from '../../primitives/Button';
import { CopyDetailsButton } from '../../primitives/CopyDetailsButton';
import { Notice } from '../../primitives/Notice';
import { besideTryAgain } from '../../primitives/StatusBlocks';
import { TRY_AGAIN_LABEL, TRYING_AGAIN_LABEL } from '../../primitives/useRetry';

/** A settings row's own failure: it could not load, or could not save. */
export interface SettingsRowFailure {
  /** Our sentence for the failure, such as `Couldn't load this.` */
  readonly message: string;
  /** Stable operation name for error telemetry. */
  readonly errorSource: string;
  /**
   * The raw reason (a server's text). Never rendered: it adds a
   * `Copy details` action that copies it for support.
   */
  readonly details?: string;
  /** Runs the failed step again; adds `Try again`. */
  readonly onRetry?: () => void;
  /** The retry is running. */
  readonly retrying?: boolean;
  readonly testId?: string;
}

/**
 * A row's failure in the row's own subtitle (Daniil, 2026-11-25): the
 * sentence takes the subtitle's place in the destructive ink, and
 * {@link SettingsRowFailureActions} puts its actions where the row's control
 * is. So a row that could not load is still one row, with no line or box
 * under it. Pass it as a `SettingsMarkLabel` subtitle or a row description
 * while the failure stands, and the usual subtitle otherwise. It reports the
 * failure once, as an `ErrorBanner` does.
 */
export function SettingsRowFailureText({
  failure,
}: {
  readonly failure: SettingsRowFailure;
}): JSX.Element {
  // With its own Try again button, the sentence does not also say it.
  const message = failure.onRetry
    ? besideTryAgain(failure.message)
    : failure.message.trim();
  return (
    // A row notice with no glyph and no actions is one line of text in the
    // subtitle's size and the destructive ink; the notice reports the
    // failure and keeps a caught message out of session replay.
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

/**
 * The actions of a row's failure, for the row's `control`, before the row's
 * own control when it still shows one: `Copy details` when there is a raw
 * reason, and `Try again` when the step can run again. In a row's control
 * they draw as the row's quiet text buttons.
 */
export function SettingsRowFailureActions({
  failure,
}: {
  readonly failure: SettingsRowFailure;
}): JSX.Element | null {
  if (failure.details === undefined && failure.onRetry === undefined) {
    return null;
  }
  return (
    <>
      {failure.details === undefined ? null : (
        <CopyDetailsButton details={failure.details} />
      )}
      {failure.onRetry === undefined ? null : failure.retrying === undefined ? (
        // A retry with no busy state keeps the button its own width.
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
