'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react';
import {
  operationAllowsTryAgain,
  operationRetryAdviceFor,
  presentAppError,
  type AppError,
  type AppErrorCode,
  type AppErrorDisplayPolicy,
  type OperationRetryAdvice,
} from '@canopy/protocol/app-errors';

import { WarningIcon, type AppIcon } from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Stack } from './Stack';
import { AppErrorDetails } from './AppErrorDetails';
import { CopyDetailsButton } from './CopyDetailsButton';
import { LoadingSpinner } from './LoadingSpinner';
import { useLoadingIndicatorStyle } from './LoadingIndicatorStyle';
import { Notice, NoticeButton, type NoticeShape } from './Notice';
import { useAppErrorRecording } from './notice-error-recording';
import { TRY_AGAIN_LABEL, TRYING_AGAIN_LABEL } from './useRetry';
import { Button } from './Button';

// Pure display components for inline error banners, failed places, loading
// placeholders, and empty states. `ErrorBanner` is the destructive `Notice`;
// the others rely on the shared Tailwind utilities and semantic roles used by
// the desktop renderer and the web app.

/**
 * A message's closing `Try again.`, which the banner's own Try again button
 * already says.
 */
const TRAILING_TRY_AGAIN = /\s*Try again\.$/;

/**
 * The copy beside a Try again button: without a closing `Try again.`, which
 * the button already says (`Couldn't load this. Try again.` reads
 * `Couldn't load this.`). A message that is only that sentence stays.
 */
export function besideTryAgain(message: string): string {
  const trimmed = message.trim();
  return trimmed.replace(TRAILING_TRY_AGAIN, '') || trimmed;
}

/**
 * The shape an `ErrorBanner` inside takes. A settings row sets `row` for
 * what sits under it, so a failed load or save there is a line of the row
 * (`NoticeShape`), not a box inside the settings box. Unset, a banner takes
 * the shape of the notices around it.
 */
const ErrorBannerShapeContext = createContext<NoticeShape | undefined>(
  undefined,
);

export function ErrorBannerShapeProvider({
  shape,
  children,
}: {
  readonly shape: NoticeShape;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ErrorBannerShapeContext.Provider value={shape}>
      {children}
    </ErrorBannerShapeContext.Provider>
  );
}

export const START_OVER_LABEL = 'Start over';
export const STARTING_OVER_LABEL = 'Starting over…';

export interface ErrorBannerProps {
  className?: string;
  /**
   * A string keeps the legacy shape: its first sentence leads as the title.
   * An `AppError` shows its catalog copy and the actions its recovery allows.
   */
  error: string | AppError | null | undefined;
  /** Stable operation name supplied by the caller for error telemetry. */
  errorSource: string;
  /** Catalog code for a classified string failure. Structured errors keep theirs. */
  displayErrorCode?: AppErrorCode;
  /**
   * The raw failure reason (a server's text). Never rendered: it adds a
   * `Copy details` action that copies it for support. Settings pass the
   * server reason here and our own sentence as `error`.
   */
  details?: string;
  /**
   * `data-testid` on the notice. The alert role sits on its copy inside it,
   * so pressing an action (`Copied`, `Trying again…`) is not announced again.
   */
  testId?: string;
  /**
   * Block the error text in session replay and out of the exported error
   * record. On by default for a string error, whose caught message can quote
   * paths and command output; pass `false` only for fixed copy. A structured
   * error shows catalog copy and stays recorded unless this is set. The
   * banner itself stays recorded.
   */
  blockMessageFromReplay?: boolean;
  /**
   * Shows a retry action in the notice's actions slot. Pass it only when
   * running the failed step again can fix the failure. An `AppError` shows it
   * for `try_again`, `wait` and defects, never for `start_over` or
   * `fix_first`, and never when its operation's advice refuses a plain retry
   * (`operationAllowsTryAgain`).
   */
  onRetry?: () => void;
  /**
   * The retry action's label. Defaults to `Try again`, the one retry verb;
   * name a different action only when it does something else (`Rescan`).
   */
  retryLabel?: string;
  /**
   * The retry is running: its capsule keeps its resting width and shows only
   * a spinner. `Trying again…` is the accessible label for a `Try again`
   * action; the banner stays, so nothing blanks.
   */
  retrying?: boolean;
  /** `Start over` for an `AppError` whose recovery is `start_over`. */
  onStartOver?: () => void;
  /** The start-over is running (`Starting over…`). */
  starting?: boolean;
  /** A corrective action (`Sign in`) shown with any recovery. */
  secondaryAction?: ReactNode;
  /** The one primary action, rendered last after every other action. */
  primaryAction?: ReactNode;
  /**
   * The host's `Report this` control, rendered only beside a defect with the
   * error whose reference the banner shows (a repeat inside the recorder's
   * window shows the first occurrence's). Hosts own the report gate and its
   * error boundary. Called during render only for defects, so it must return
   * elements and never call hooks itself.
   */
  reportAction?: (error: AppError) => ReactNode;
  /** The host's raw-detail policy. Missing fails closed (no raw detail). */
  displayPolicy?: AppErrorDisplayPolicy;
  /** The reference row. Defaults to on for defects only. */
  showReference?: boolean;
  onDismiss?: () => void;
  dismissLabel?: string;
  dismissTestId?: string;
  /**
   * For a boundary's own fallback, whose caught error is already reported, so
   * the crash does not also record as a surfaced banner.
   */
  errorRecordingDisabled?: boolean;
}

/**
 * The inline banner for a failure the person can act on where it happened.
 * A failed dialog action sits above the dialog's footer; a field's own
 * validation uses {@link FieldError} instead.
 */
export function ErrorBanner({
  className,
  ...props
}: ErrorBannerProps): JSX.Element | null {
  const { error } = props;
  if (!error) return null;
  const banner =
    typeof error === 'string' ? (
      <StringErrorBanner {...props} className={className} error={error} />
    ) : (
      <AppErrorBanner {...props} className={className} error={error} />
    );
  return className === undefined ? (
    <div className="pb-4">{banner}</div>
  ) : (
    banner
  );
}

function StringErrorBanner({
  className,
  error,
  errorSource,
  blockMessageFromReplay = true,
  onRetry,
  retryLabel = TRY_AGAIN_LABEL,
  retrying = false,
  testId,
  details,
  secondaryAction,
  primaryAction,
  onDismiss,
  dismissLabel,
  dismissTestId,
  errorRecordingDisabled = false,
  displayErrorCode,
}: ErrorBannerProps & { error: string }): JSX.Element {
  const shape = useContext(ErrorBannerShapeContext);
  const retry = onRetry ? (
    <NoticeButton
      onClick={onRetry}
      busy={retrying}
      busyLabel={
        retryLabel === TRY_AGAIN_LABEL ? TRYING_AGAIN_LABEL : undefined
      }
    >
      {retryLabel}
    </NoticeButton>
  ) : null;
  const copyDetails = details ? <CopyDetailsButton details={details} /> : null;
  const actions =
    retry || copyDetails || secondaryAction || primaryAction ? (
      <>
        {secondaryAction}
        {copyDetails}
        {retry}
        {primaryAction}
      </>
    ) : undefined;
  const dismiss = onDismiss
    ? { onDismiss, ...(dismissLabel ? { dismissLabel } : {}), dismissTestId }
    : {};
  // Errors that can quote command output put the block class on the title
  // and message.
  const textClass = blockMessageFromReplay ? REPLAY_BLOCK_CLASS : '';
  // With its own Try again button, the message does not also say it.
  const trimmed =
    onRetry && retryLabel === TRY_AGAIN_LABEL
      ? besideTryAgain(error)
      : error.trim();
  // An error string is usually "what failed. what to do." — lead with the
  // first sentence as the title and let the rest follow it in the quieter
  // ink, so every caller gets the title-then-explanation shape for free.
  // The second sentence must open like one (a capital, a digit, or a
  // quote), so an abbreviation such as "e.g. timeouts" does not end the
  // title early.
  const split = /^(.*?[.!?])\s+((?=[A-Z0-9"'\u2018\u201C])\S[\s\S]*)$/.exec(
    trimmed,
  );
  const title = split?.[1] ?? '';
  const message = split?.[2] ?? '';
  if (!title || !message) {
    return (
      <Notice
        intent="destructive"
        liveRegionScope="content"
        className={className}
        actions={actions}
        data-testid={testId}
        {...dismiss}
        errorSource={errorSource}
        {...(displayErrorCode === undefined ? {} : { displayErrorCode })}
        errorRecordingChokePoint="banner"
        shape={shape}
        errorRecordingDisabled={errorRecordingDisabled}
      >
        <span className={textClass}>{trimmed}</span>
      </Notice>
    );
  }
  return (
    <Notice
      intent="destructive"
      liveRegionScope="content"
      title={<span className={textClass}>{title}</span>}
      className={className}
      actions={actions}
      data-testid={testId}
      {...dismiss}
      errorSource={errorSource}
      {...(displayErrorCode === undefined ? {} : { displayErrorCode })}
      errorRecordingChokePoint="banner"
      shape={shape}
      errorRecordingDisabled={errorRecordingDisabled}
    >
      <span className={textClass}>{message}</span>
    </Notice>
  );
}

/** A `retryAt` the banner can wait for; anything else invents no countdown. */
function usableDeadline(error: AppError): number | undefined {
  if (error.recovery !== 'wait') return undefined;
  const at = error.retryAt;
  return typeof at === 'number' &&
    Number.isFinite(at) &&
    at > 0 &&
    Number.isFinite(new Date(at).getTime())
    ? at
    : undefined;
}

// Long waits re-check the clock in steps; one timer never spans hours.
const MAX_DEADLINE_STEP_MS = 60_000;

/** Whether `deadline` has passed, updating when it does. Never runs anything. */
function useDeadlineReached(deadline: number | undefined): boolean {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === undefined) return undefined;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      // Record the passing once; a `now` already past the deadline must not
      // set state again, or each update re-runs this effect.
      if (now < deadline) setNow(Date.now());
      return undefined;
    }
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(remaining, MAX_DEADLINE_STEP_MS),
    );
    return (): void => clearTimeout(timer);
  }, [deadline, now]);
  return deadline === undefined || now >= deadline;
}

function formatDeadline(deadline: number): string {
  const at = new Date(deadline);
  const sameDay = at.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(
    undefined,
    sameDay
      ? { hour: 'numeric', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  ).format(at);
}

/**
 * Whether a recovery action shows: the recovery allows it and it was passed.
 * A retry also needs the failed operation's consent when it gave advice: a
 * failure it says must never be retried, or whose effects it doesn't know,
 * keeps only its own recovery (CAN-8617). Without advice, as before.
 */
function offersRecovery(
  error: AppError,
  advice: OperationRetryAdvice | undefined,
  onRetry: (() => void) | undefined,
  onStartOver: (() => void) | undefined,
): boolean {
  if (error.recovery === 'start_over') return onStartOver !== undefined;
  return (
    onRetry !== undefined &&
    (advice === undefined || operationAllowsTryAgain(advice)) &&
    (error.kind === 'defect' ||
      error.recovery === 'try_again' ||
      error.recovery === 'wait')
  );
}

/** `Start over`, or a retry held until a `wait` error's deadline passes. */
function AppErrorRecoveryAction({
  error,
  advice,
  deadline,
  due,
  onRetry,
  retryLabel,
  retrying,
  onStartOver,
  starting,
}: {
  error: AppError;
  advice: OperationRetryAdvice | undefined;
  deadline: number | undefined;
  due: boolean;
  onRetry: (() => void) | undefined;
  retryLabel: string;
  retrying: boolean;
  onStartOver: (() => void) | undefined;
  starting: boolean;
}): JSX.Element | null {
  if (!offersRecovery(error, advice, onRetry, onStartOver)) return null;
  if (onStartOver && error.recovery === 'start_over')
    return (
      <NoticeButton
        onClick={onStartOver}
        busy={starting}
        busyLabel={STARTING_OVER_LABEL}
      >
        {START_OVER_LABEL}
      </NoticeButton>
    );
  return (
    <NoticeButton
      onClick={(): void => {
        // Re-check the clock: a stale render must not retry early.
        if (deadline !== undefined && Date.now() < deadline) return;
        onRetry?.();
      }}
      busy={retrying}
      busyLabel={
        retryLabel === TRY_AGAIN_LABEL ? TRYING_AGAIN_LABEL : undefined
      }
      aria-disabled={due ? undefined : true}
    >
      {retryLabel}
    </NoticeButton>
  );
}

function AppErrorBanner({
  className,
  error,
  errorSource,
  blockMessageFromReplay = false,
  onRetry,
  retryLabel = TRY_AGAIN_LABEL,
  retrying = false,
  onStartOver,
  starting = false,
  secondaryAction,
  primaryAction,
  reportAction,
  displayPolicy,
  showReference,
  testId,
  details,
  onDismiss,
  dismissLabel,
  dismissTestId,
  errorRecordingDisabled = false,
}: Omit<ErrorBannerProps, 'error'> & { error: AppError }): JSX.Element {
  const referenceId =
    useAppErrorRecording(error, {
      enabled: !errorRecordingDisabled,
      chokePoint: 'banner',
      identifier: errorSource,
    }) ?? error.referenceId;
  // Stable while `error` and its reference are: the host's report control keys
  // on the reference, which switches only when a banner for this error learns
  // the canonical one (normally the commit after its first paint).
  const shown = useMemo<AppError>(
    () =>
      referenceId === error.referenceId ? error : { ...error, referenceId },
    [error, referenceId],
  );
  const advice = useMemo(() => operationRetryAdviceFor(error), [error]);
  const retryAllowed = advice === undefined || operationAllowsTryAgain(advice);
  const deadline = usableDeadline(error);
  const due = useDeadlineReached(deadline);
  // The reference row and its copy control read the shown reference.
  const presentation = presentAppError(shown, displayPolicy ?? {});
  const defect = error.kind === 'defect';
  const recoveryAction = (
    <AppErrorRecoveryAction
      error={error}
      advice={advice}
      deadline={deadline}
      due={due}
      onRetry={onRetry}
      retryLabel={retryLabel}
      retrying={retrying}
      onStartOver={onStartOver}
      starting={starting}
    />
  );
  const copyDetails = details ? <CopyDetailsButton details={details} /> : null;
  const report = defect && reportAction ? reportAction(shown) : null;
  const actions =
    offersRecovery(error, advice, onRetry, onStartOver) ||
    copyDetails ||
    secondaryAction ||
    primaryAction ||
    report ? (
      <>
        {secondaryAction}
        {report}
        {copyDetails}
        {recoveryAction}
        {primaryAction}
      </>
    ) : undefined;
  const referenceShown = showReference ?? defect;
  const waitLine =
    deadline !== undefined && !due && retryAllowed ? (
      <span>You can try again at {formatDeadline(deadline)}.</span>
    ) : null;
  const detail =
    waitLine || referenceShown ? (
      <div className="flex flex-col gap-1">
        {waitLine}
        {referenceShown ? (
          <AppErrorDetails
            presentation={presentation}
            {...(testId ? { dataTestId: `${testId}-details` } : {})}
          />
        ) : null}
      </div>
    ) : undefined;
  const textClass = blockMessageFromReplay ? REPLAY_BLOCK_CLASS : '';
  const shape = useContext(ErrorBannerShapeContext);
  const { title, description } = presentation.copy;
  const dismiss = onDismiss
    ? { onDismiss, ...(dismissLabel ? { dismissLabel } : {}), dismissTestId }
    : {};
  return (
    <Notice
      intent="destructive"
      liveRegionScope="content"
      {...(description === undefined
        ? {}
        : { title: <span className={textClass}>{title}</span> })}
      className={className}
      actions={actions}
      detail={detail}
      data-testid={testId}
      data-app-error-code={error.code}
      {...dismiss}
      shape={shape}
      // The structured error records itself above; the text recorder would
      // count the same failure again without its code or reference.
      errorRecordingDisabled
    >
      <span className={textClass}>{description ?? title}</span>
    </Notice>
  );
}

/** Room a failed place holds: a page's list, or a side panel's body. */
export type ErrorStateSpace = 'page' | 'panel';

const ERROR_STATE_SPACE_CLASS_NAMES: Record<ErrorStateSpace, string> = {
  page: 'py-16',
  panel: 'py-12',
};

/**
 * A whole place that couldn't load: a page's list or a side panel's body.
 * It takes the place of the content only; the page title, tabs, and toolbar
 * around it stay.
 *
 * The shared {@link EmptyState} with the warning glyph: the glyph alone in
 * the quiet ink with no tile behind it, one sentence that opens with
 * `Couldn't…`, and at most one `Try again` capsule, so a failed place reads
 * like an empty one (`SearchEmptyState`) apart from its glyph. While
 * `retrying`, the capsule spins in place (`Trying again…`) and the state
 * stays on screen, so the place never blanks between tries. A failure
 * retrying cannot fix passes no `onRetry`.
 *
 * Part of a page failing is not this: use one `ErrorBanner` above what did
 * load. A failed action is an `ErrorBanner` beside where it ran.
 */
export function ErrorState({
  message,
  onRetry,
  retryLabel = TRY_AGAIN_LABEL,
  retryVariant = 'secondary',
  retryingLabel,
  retrying = false,
  space = 'page',
  testId,
  retryTestId,
  details,
  secondaryAction,
  footer,
  subtitle,
}: {
  /**
   * One sentence: `Couldn't load workflows.` A string is blocked from session
   * replay; pass raw failure text as `details`.
   */
  message: ReactNode;
  /**
   * The raw failure reason (a server's text). Never rendered: it adds a
   * `Copy details` action beside `Try again` that copies it for support.
   */
  details?: string;
  /** A quiet action after `Try again`, which stays first and most prominent. */
  secondaryAction?: ReactNode;
  /** Quiet content under the actions, such as a closed `Details`. */
  footer?: ReactNode;
  /** Between the message and the actions, such as a reference row. */
  subtitle?: ReactNode;
  /** Shows `Try again`. Omit when trying again can't fix it. */
  onRetry?: () => void;
  /** A recovery that names its scope (`Reload panel`) in place of `Try again`. */
  retryLabel?: string;
  /** `primary` when the recovery is the place's one main action. */
  retryVariant?: 'primary' | 'secondary';
  /**
   * The progress verb a named recovery announces while busy (`Reloading
   * panel…`). `Try again` always announces `Trying again…`.
   */
  retryingLabel?: string;
  retrying?: boolean;
  space?: ErrorStateSpace;
  testId?: string;
  retryTestId?: string;
}): JSX.Element {
  const actions =
    onRetry || details || secondaryAction ? (
      <div className="flex flex-wrap items-center justify-center gap-2">
        {details ? <CopyDetailsButton details={details} /> : null}
        {onRetry ? (
          <Button
            variant={retryVariant}
            size="sm"
            loading={retrying}
            // The spinner alone shows progress, so the capsule keeps the
            // width of its label instead of reserving one for the busy text.
            loadingSpinnerOnly
            loadingLabel={
              retryLabel === TRY_AGAIN_LABEL
                ? TRYING_AGAIN_LABEL
                : retryingLabel
            }
            onClick={onRetry}
            data-testid={retryTestId}
          >
            {retryLabel}
          </Button>
        ) : null}
        {secondaryAction}
      </div>
    ) : undefined;
  return (
    <div
      data-testid={testId}
      data-error-state={space}
      className={`px-4 ${ERROR_STATE_SPACE_CLASS_NAMES[space]}`}
    >
      <EmptyState
        inset="none"
        spacing="relaxed"
        titleWeight="normal"
        icon={
          <WarningIcon size="xl" aria-hidden="true" className="fg-tertiary" />
        }
        title={
          // A string message can be a caught message quoting paths and
          // command output, so replay skips it (CAN-7102).
          <span
            role="alert"
            className={
              typeof message === 'string'
                ? `text-pretty ${REPLAY_BLOCK_CLASS}`
                : 'text-pretty'
            }
          >
            {onRetry &&
            retryLabel === TRY_AGAIN_LABEL &&
            typeof message === 'string'
              ? besideTryAgain(message)
              : message}
          </span>
        }
        subtitle={subtitle}
        action={
          footer ? (
            <div className="flex min-w-0 max-w-full flex-col items-center gap-3">
              {actions}
              {footer}
            </div>
          ) : (
            actions
          )
        }
      />
    </div>
  );
}

/**
 * Room a loading placeholder holds while its content arrives, named for the
 * space it stands in for. `inline` sits in flow like a line of text; `fill`
 * takes its container's full height and centers the label in it.
 */
export type LoadingPlaceholderSpace =
  | 'inline'
  | 'compact'
  | 'section'
  | 'panel'
  | 'page'
  | 'fill';

const LOADING_PLACEHOLDER_SPACE_CLASS_NAMES: Record<
  LoadingPlaceholderSpace,
  string
> = {
  inline: '',
  compact: 'py-4',
  section: 'py-8',
  panel: 'py-12',
  page: 'py-16',
  fill: 'h-full',
};

/**
 * A region's loading state. Under the `text` loading style it shows `label`
 * ("Loading…" by default). Under `spinner`, a placeholder without a `label`
 * is the spinner alone; a label that says what is loading still shows as
 * text, with the spinner when `showSpinner` is set.
 */
export function LoadingPlaceholder({
  label,
  space = 'panel',
  className = '',
  showSpinner = false,
  style,
}: {
  label?: string;
  space?: LoadingPlaceholderSpace;
  /** Placement only: flex participation, margin, and alignment. */
  className?: string;
  showSpinner?: boolean;
  style?: CSSProperties;
}): JSX.Element {
  const indicatorStyle = useLoadingIndicatorStyle();
  const spinnerStyle = indicatorStyle === 'spinner';
  return (
    <div
      className={`flex items-center justify-center gap-2 ${LOADING_PLACEHOLDER_SPACE_CLASS_NAMES[space]} ${className}`}
      style={style}
    >
      {spinnerStyle && label === undefined ? (
        <LoadingSpinner tone="secondary" sizePx={14} />
      ) : (
        <>
          {showSpinner && (
            <LoadingSpinner
              tone="secondary"
              sizePx={spinnerStyle ? 14 : undefined}
            />
          )}
          <p className="text-s fg-secondary">{label ?? 'Loading…'}</p>
        </>
      )}
    </div>
  );
}

/**
 * Empty-state and hero art sizes. They are not icon sizes: only `EmptyState`
 * draws art this large (docs/design/icons.md#sizes).
 */
export type EmptyStateArtSize = 32 | 40;

/**
 * An empty list inside a card, popover or nav list: one quiet line at the
 * row's height, sitting at the host's row inset, with no frame, glyph or
 * heading. A page or panel body that is empty uses {@link EmptyState}.
 */
export function EmptyStateRow({
  title,
  testId,
}: {
  /** One short sentence: `No teams yet`. A node, to block a value from replay. */
  title: ReactNode;
  testId?: string;
}): JSX.Element {
  return (
    <p
      data-testid={testId}
      className="flex min-h-10 items-center py-3 text-s text-pretty fg-tertiary"
    >
      {title}
    </p>
  );
}

/**
 * Missing secondary content in an otherwise populated row, preview or
 * control group. Inherits the host's type size and has no row inset.
 */
export function EmptyStateText({
  title,
  tone = 'quiet',
}: {
  title: string;
  tone?: 'inherit' | 'secondary' | 'quiet';
}): JSX.Element {
  const ink = {
    inherit: '',
    secondary: 'fg-secondary',
    quiet: 'fg-tertiary',
  }[tone];
  return <span className={ink || undefined}>{title}</span>;
}

/** The art's line, in drawn pixels, at either art size. */
const EMPTY_STATE_ART_STROKE_PX = 1.5;

export function EmptyState({
  testId,
  icon,
  art: Art,
  artSize = 32,
  title,
  subtitle,
  action,
  tone = 'default',
  titleWeight = 'medium',
  inset = 'default',
  spacing = 'default',
}: {
  testId?: string;
  /**
   * Optional glyph rendered above the title.
   *
   * An empty state is not automatically a failure - "everyone already has
   * access" and "no results for this query" are different outcomes that read
   * identically as bare prose. The icon is what distinguishes them at a
   * glance, so callers own both the glyph and its color (only a genuinely
   * good outcome should be colored `fg-success`; if every state were green
   * the color would stop meaning anything).
   *
   * Optional by design: every existing caller renders exactly as before.
   */
  icon?: ReactNode;
  /**
   * Art drawn above the title at `artSize`, in place of `icon`. Empty-state
   * art is sized here, never at the call site.
   */
  art?: AppIcon;
  /** 32px (default) or 40px for a page-level hero. */
  artSize?: EmptyStateArtSize;
  /** A node, so a caller can block one value in it from session replay. */
  title: ReactNode;
  /**
   * How to fill the empty state. Omit when the title already says enough. A
   * node (a failure's reference row) renders in the same caption ink.
   */
  subtitle?: ReactNode;
  action?: ReactNode;
  /**
   * Quiet placeholders use supporting ink for the title and icon. `subtle`
   * steps both lines down one ink (secondary title, tertiary subtitle), for
   * a hint in an empty surface the person is about to fill, such as a new
   * chat (Daniil, 2026-11-30).
   */
  tone?: 'default' | 'quiet' | 'subtle';
  /** Keep explanatory empty-state titles at regular body weight when needed. */
  titleWeight?: 'normal' | 'medium';
  /** `none` drops the page-level vertical inset for a host that centers it. */
  inset?: 'default' | 'none';
  /** `relaxed` gives the icon a wider gap above the title. */
  spacing?: 'default' | 'relaxed';
}): JSX.Element {
  return (
    <div
      data-testid={testId}
      className={`flex flex-col items-center justify-center text-center ${inset === 'none' ? '' : 'py-16'}`}
    >
      <Stack gap="block" align="center">
        <Stack gap={spacing === 'relaxed' ? 'group' : 'item'} align="center">
          {(icon || Art) && (
            // The art is a quiet mark over the words, in tertiary ink with a
            // thin line; a caller's own `icon` keeps the color it sets.
            <div
              className={`flex items-center justify-center ${tone === 'quiet' ? 'fg-quaternary' : 'fg-tertiary'}`}
            >
              {Art ? (
                <Art
                  size={artSize}
                  exactSize
                  drawnStrokeWidth={EMPTY_STATE_ART_STROKE_PX}
                  aria-hidden
                />
              ) : (
                icon
              )}
            </div>
          )}
          {/* The words keep to a narrow measure so a sentence breaks into
              two even lines under the art instead of running the width of
              the page (Daniil, 2026-11-26). */}
          <Stack gap="tight" align="center">
            <h3
              className={`max-w-xs text-s text-balance ${titleWeight === 'normal' ? 'font-normal' : 'font-medium'} ${tone === 'quiet' ? 'fg-quaternary' : tone === 'subtle' ? 'fg-secondary' : 'fg-primary'}`}
            >
              {title}
            </h3>
            {typeof subtitle === 'string' ? (
              subtitle ? (
                <p
                  className={`max-w-xs text-xs text-balance ${tone === 'subtle' ? 'fg-tertiary' : 'fg-secondary'}`}
                >
                  {subtitle}
                </p>
              ) : null
            ) : subtitle ? (
              <div
                className={`max-w-xs text-xs text-balance ${tone === 'subtle' ? 'fg-tertiary' : 'fg-secondary'}`}
              >
                {subtitle}
              </div>
            ) : null}
          </Stack>
        </Stack>
        {action && <div>{action}</div>}
      </Stack>
    </div>
  );
}
