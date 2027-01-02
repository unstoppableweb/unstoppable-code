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

const TRAILING_TRY_AGAIN = /(^|[.!?…)"'’”])\s*Try again\.$/;

export function besideTryAgain(message: string): string {
  const trimmed = message.trim();
  return trimmed.replace(TRAILING_TRY_AGAIN, '$1') || trimmed;
}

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
  error: string | AppError | null | undefined;
  errorSource: string;
  displayErrorCode?: AppErrorCode;
  details?: string;
  testId?: string;
  blockMessageFromReplay?: boolean;
  onRetry?: () => void;
  retryLabel?: string;
  retrying?: boolean;
  onStartOver?: () => void;
  starting?: boolean;
  secondaryAction?: ReactNode;
  primaryAction?: ReactNode;
  reportAction?: (error: AppError) => ReactNode;
  displayPolicy?: AppErrorDisplayPolicy;
  showReference?: boolean;
  onDismiss?: () => void;
  dismissLabel?: string;
  dismissTestId?: string;
  errorRecordingDisabled?: boolean;
}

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
  const textClass = blockMessageFromReplay ? REPLAY_BLOCK_CLASS : '';
  const trimmed =
    onRetry && retryLabel === TRY_AGAIN_LABEL
      ? besideTryAgain(error)
      : error.trim();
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

const MAX_DEADLINE_STEP_MS = 60_000;

function useDeadlineReached(deadline: number | undefined): boolean {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === undefined) return undefined;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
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

export interface FailureRecoveryOffer {
  readonly label?: string;
  readonly busyLabel?: string;
  readonly waitLine?: string;
}

export function useFailureRecoveryOffer(
  error: string | AppError | undefined,
): FailureRecoveryOffer {
  const appError = typeof error === 'object' ? error : undefined;
  const deadline =
    appError === undefined ? undefined : usableDeadline(appError);
  const due = useDeadlineReached(deadline);
  if (error === undefined) return {};
  const tryAgain = { label: TRY_AGAIN_LABEL, busyLabel: TRYING_AGAIN_LABEL };
  if (appError === undefined) return tryAgain;
  const run = (): void => undefined;
  if (!offersRecovery(appError, operationRetryAdviceFor(appError), run, run))
    return {};
  if (appError.recovery === 'start_over')
    return { label: START_OVER_LABEL, busyLabel: STARTING_OVER_LABEL };
  return deadline !== undefined && !due
    ? { waitLine: `You can try again at ${formatDeadline(deadline)}.` }
    : tryAgain;
}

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
  const shown = useMemo<AppError>(
    () =>
      referenceId === error.referenceId ? error : { ...error, referenceId },
    [error, referenceId],
  );
  const advice = useMemo(() => operationRetryAdviceFor(error), [error]);
  const retryAllowed = advice === undefined || operationAllowsTryAgain(advice);
  const deadline = usableDeadline(error);
  const due = useDeadlineReached(deadline);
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
      errorRecordingDisabled
    >
      <span className={textClass}>{description ?? title}</span>
    </Notice>
  );
}

export type ErrorStateSpace = 'page' | 'panel';

const ERROR_STATE_SPACE_CLASS_NAMES: Record<ErrorStateSpace, string> = {
  page: 'py-16',
  panel: 'py-12',
};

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
  message: ReactNode;
  details?: string;
  secondaryAction?: ReactNode;
  footer?: ReactNode;
  subtitle?: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  retryVariant?: 'primary' | 'secondary';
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

export function LoadingPlaceholder({
  label,
  space = 'panel',
  className = '',
  showSpinner = false,
  style,
}: {
  label?: string;
  space?: LoadingPlaceholderSpace;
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

export type EmptyStateArtSize = 32 | 40;

export function EmptyStateRow({
  title,
  testId,
}: {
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
  icon?: ReactNode;
  art?: AppIcon;
  artSize?: EmptyStateArtSize;
  title: ReactNode;
  subtitle?: ReactNode;
  action?: ReactNode;
  tone?: 'default' | 'quiet' | 'subtle';
  titleWeight?: 'normal' | 'medium';
  inset?: 'default' | 'none';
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
