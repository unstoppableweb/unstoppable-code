'use client';

import {
  createContext,
  forwardRef,
  isValidElement,
  useContext,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import type { AppErrorCode } from '@canopy/protocol/app-errors';
import {
  CircleCheckIcon,
  CloseMediumIcon,
  InfoIcon,
  WarningIcon,
} from '../icons/AppIcons';
import {
  Button,
  QuietSecondaryButtons,
  buttonClassName,
  isAriaDisabled,
} from './Button';
import { LoadingSpinner } from './LoadingSpinner';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import {
  useNoticeErrorRecording,
  type NoticeErrorChokePoint,
} from './notice-error-recording';
import { ReservedLabel } from './busy-layers';
import type { ComposerNoticeKind } from './composer-notice-order';
import {
  ComposerNoticeStackMembers,
  useComposerNoticeRankContext,
  useComposerNoticeSlot,
  useInsideComposerNoticeStack,
} from './composer-notice-slot';

export type NoticeButtonVariant = 'primary' | 'secondary';

export type NoticeButtonSize = 'sm' | 'compact';

const NoticeButtonSizeContext = createContext<NoticeButtonSize | null>(null);

const NoticeRegionActionSizeContext = createContext<NoticeButtonSize | null>(
  null,
);

export function noticeButtonClassName(
  variant: NoticeButtonVariant = 'secondary',
  className = '',
  size: NoticeButtonSize = 'sm',
): string {
  return buttonClassName({
    variant,
    size,
    className: `max-w-full whitespace-nowrap ${className}`,
  });
}

export interface NoticeButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: NoticeButtonVariant;
  icon?: ReactNode;
  busy?: boolean;
  busyLabel?: ReactNode;
}

export const NoticeButton = forwardRef<HTMLButtonElement, NoticeButtonProps>(
  function NoticeButton(
    {
      variant = 'secondary',
      type = 'button',
      className = '',
      icon,
      busy,
      busyLabel,
      disabled,
      children,
      ...props
    },
    ref,
  ): JSX.Element {
    const noticeSize = useContext(NoticeButtonSizeContext);
    const regionSize = useContext(NoticeRegionActionSizeContext);
    const size = noticeSize ?? regionSize ?? 'sm';
    const isBusy =
      busy === true ||
      props['aria-busy'] === true ||
      props['aria-busy'] === 'true';
    const [restingContent, setRestingContent] = useState({
      label: children,
      icon,
    });
    if (
      !isBusy &&
      (restingContent.label !== children || restingContent.icon !== icon)
    ) {
      setRestingContent({ label: children, icon });
    }
    const sizingIcon = isBusy ? restingContent.icon : icon;
    const hasIcon = sizingIcon !== undefined && sizingIcon !== null;
    const glyph = hasIcon ? (
      <span aria-hidden="true" className="inline-flex shrink-0">
        {sizingIcon}
      </span>
    ) : undefined;
    return (
      <Button
        ref={ref}
        type={type}
        variant={variant}
        size={size}
        className={`max-w-full whitespace-nowrap ${className}`}
        {...props}
        disabled={
          (isBusy && !isAriaDisabled(props['aria-disabled'])) || disabled
        }
        aria-busy={isBusy ? true : props['aria-busy']}
        busyAppearance="preserved"
      >
        <span className="relative inline-flex min-w-0 max-w-full">
          <span
            aria-hidden={isBusy ? true : undefined}
            className={`inline-flex min-w-0 max-w-full items-center justify-center gap-1.5 ${isBusy ? 'invisible' : ''}`}
          >
            {glyph}
            {isBusy ? <ReservedLabel label={restingContent.label} /> : children}
          </span>
          {isBusy ? (
            <span className="absolute inset-0 flex items-center justify-center">
              <LoadingSpinner decorative />
              <span className="sr-only">
                {busyLabel ?? restingContent.label}
              </span>
            </span>
          ) : null}
        </span>
      </Button>
    );
  },
);

NoticeButton.displayName = 'NoticeButton';

export type NoticeIntent = 'neutral' | 'attention' | 'destructive' | 'positive';

export type NoticeActionsPlacement = 'trailing' | 'below';

const NARROW_UNDER_DISMISS =
  '@max-sm/notice:-mr-9 @max-sm/notice:grow @max-sm/notice:max-w-none';

interface NoticeContentProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'title' | 'children'
> {
  readonly ref?: Ref<HTMLDivElement>;
  icon?: ReactNode;
  title?: ReactNode;
  children: ReactNode;
  detail?: ReactNode;
  detailGap?: 'inline';
  announceDetail?: boolean;
  actions?: ReactNode;
  actionsPlacement?: NoticeActionsPlacement;
  onDismiss?: () => void;
  dismissLabel?: string;
  dismissLabelledBy?: string;
  dismissDisabled?: boolean;
  dismissTestId?: string;
  role?: 'status' | 'alert' | 'none';
  announcement?: 'assertive';
  liveRegionScope?: 'notice' | 'content';
  shape?: NoticeShape;
  surface?: NoticeSurface;
  titleLayout?: NoticeTitleLayout;
  errorRecordingChokePoint?: NoticeErrorChokePoint;
  errorRecordingDisabled?: boolean;
  displayErrorCode?: AppErrorCode;
  composerRank?: ComposerNoticeKind;
}

export type NoticeProps = NoticeContentProps &
  (
    | { intent?: Exclude<NoticeIntent, 'destructive'>; errorSource?: string }
    | { intent?: NoticeIntent; errorSource: string }
    | {
        intent?: NoticeIntent;
        errorSource?: never;
        errorRecordingDisabled: true;
      }
  );

export type NoticeTitleLayout = 'inline' | 'stacked';

export type NoticeSurface = 'tray' | 'none';

function titleNeedsStop(title: ReactNode): boolean {
  const text = nodeText(title);
  if (text === null) return true;
  return !/[.:!?…]$/.test(text.trimEnd());
}

function nodeText(node: ReactNode): string | null {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    const parts = node.map(nodeText);
    return parts.some((part) => part === null) ? null : parts.join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return nodeText(node.props.children);
  }
  return null;
}

const INTENT_ICON_CLASS: Record<NoticeIntent, string> = {
  neutral: 'fg-secondary',
  attention: 'fg-warning',
  destructive: 'fg-destructive',
  positive: 'fg-success',
};

function defaultIcon(intent: NoticeIntent): JSX.Element {
  switch (intent) {
    case 'attention':
    case 'destructive':
      return <WarningIcon size="sm" aria-hidden="true" />;
    case 'positive':
      return <CircleCheckIcon size="sm" aria-hidden="true" />;
    default:
      return <InfoIcon size="sm" aria-hidden="true" />;
  }
}

export type NoticeShape =
  | 'default'
  | 'composer'
  | 'toast'
  | 'settings'
  | 'menu'
  | 'row';

const NoticeShapeContext = createContext<NoticeShape>('default');

const ACTION_SIZE_BY_SHAPE: Record<NoticeShape, NoticeButtonSize> = {
  default: 'sm',
  composer: 'compact',
  toast: 'sm',
  settings: 'compact',
  menu: 'compact',
  row: 'compact',
};

export const NOTICE_TRAY_SURFACE_CLASS =
  'bg-base bg-[linear-gradient(var(--bg-subtle),var(--bg-subtle))] ring-[length:var(--border-hairline)] ring-line-secondary';

const TRAY_RADIUS_BY_SHAPE: Record<NoticeShape, string> = {
  default: 'rounded-xl',
  composer: 'rounded-xl',
  toast: 'rounded-2xl',
  settings: 'rounded-lg',
  menu: 'rounded-md',
  row: 'rounded-lg',
};

export function NoticeShapeProvider({
  shape,
  actionSize,
  children,
}: {
  shape: NoticeShape;
  actionSize?: NoticeButtonSize;
  children: ReactNode;
}): JSX.Element {
  const shaped = (
    <NoticeShapeContext.Provider value={shape}>
      {children}
    </NoticeShapeContext.Provider>
  );
  return actionSize === undefined ? (
    shaped
  ) : (
    <NoticeRegionActionSizeContext.Provider value={actionSize}>
      {shaped}
    </NoticeRegionActionSizeContext.Provider>
  );
}

export function ComposerNoticeStack({
  children,
  'data-testid': testId,
}: {
  children: ReactNode;
  'data-testid'?: string;
}): JSX.Element {
  return (
    <NoticeShapeProvider shape="composer">
      <div
        data-testid={testId}
        data-composer-notice-stack
        className="flex flex-col gap-2 pb-2 empty:hidden"
      >
        <ComposerNoticeStackMembers>{children}</ComposerNoticeStackMembers>
      </div>
    </NoticeShapeProvider>
  );
}

export function Notice({
  intent = 'neutral',
  icon,
  title,
  children,
  detail,
  detailGap,
  announceDetail = false,
  actions,
  actionsPlacement = 'trailing',
  onDismiss,
  dismissLabel = 'Dismiss',
  dismissLabelledBy,
  dismissDisabled = false,
  dismissTestId,
  role,
  announcement,
  liveRegionScope = 'notice',
  shape,
  surface = 'tray',
  titleLayout = 'inline',
  errorSource,
  displayErrorCode,
  errorRecordingChokePoint = 'notice',
  errorRecordingDisabled = false,
  composerRank,
  className = '',
  ...rest
}: NoticeProps): JSX.Element | null {
  const contextShape = useContext(NoticeShapeContext);
  const insideComposerStack = useInsideComposerNoticeStack();
  const contextRank = useComposerNoticeRankContext();
  const slotKind: ComposerNoticeKind | null = insideComposerStack
    ? (composerRank ?? contextRank ?? 'unranked')
    : null;
  const testId: unknown = Reflect.get(rest, 'data-testid');
  const slotStatus = useComposerNoticeSlot(slotKind, {
    onOutranked: onDismiss,
    ...(typeof testId === 'string' ? { label: testId } : {}),
  });
  const shown = slotStatus === 'shown';
  const resolvedShape = shape ?? contextShape;
  const regionActionSize = useContext(NoticeRegionActionSizeContext);
  const actionSize =
    shape === undefined && regionActionSize !== null
      ? regionActionSize
      : ACTION_SIZE_BY_SHAPE[resolvedShape];
  const composerShape = resolvedShape === 'composer';
  const toastShape = resolvedShape === 'toast';
  const rowShape = resolvedShape === 'row';
  const drawnSurface = rowShape ? 'none' : surface;
  const pullControlsIn = resolvedShape === 'default';
  const recordsError =
    intent === 'destructive' && !toastShape && !errorRecordingDisabled;
  const copyRef = useNoticeErrorRecording({
    enabled: recordsError && shown,
    chokePoint: errorRecordingChokePoint,
    identifier: errorSource,
    textKey: recordsError
      ? [title, children, detail].map(nodeText).join('\u0000')
      : '',
    displayErrorCode,
  });
  const copy =
    intent === 'destructive' && typeof children === 'string' ? (
      <span className={REPLAY_BLOCK_CLASS}>{children}</span>
    ) : (
      children
    );
  if (!shown) return null;
  const detailCopy =
    intent === 'destructive' && typeof detail === 'string' ? (
      <span className={REPLAY_BLOCK_CLASS}>{detail}</span>
    ) : (
      detail
    );
  const resolvedIcon = icon === undefined ? defaultIcon(intent) : icon;
  const resolvedRole =
    role ??
    (announcement === 'assertive' || intent === 'destructive'
      ? 'alert'
      : 'status');
  const live = resolvedRole !== 'none';
  const hasActions = actions !== undefined && actions !== null;
  const lineInset =
    detailGap === 'inline' || !rowShape || hasActions ? 'pt-1.25' : '';
  const trailingActions = hasActions && actionsPlacement === 'trailing';
  const actionNodes = hasActions ? (
    <NoticeButtonSizeContext.Provider value={actionSize}>
      {rowShape ? (
        <QuietSecondaryButtons value>{actions}</QuietSecondaryButtons>
      ) : (
        actions
      )}
    </NoticeButtonSizeContext.Provider>
  ) : null;

  return (
    <div
      {...(live && liveRegionScope === 'notice'
        ? {
            role: resolvedRole,
            'aria-live': resolvedRole === 'alert' ? 'assertive' : 'polite',
          }
        : {})}
      data-notice-intent={intent}
      data-notice-shape={resolvedShape}
      data-composer-notice-kind={slotKind ?? undefined}
      data-notice-surface={drawnSurface}
      className={`flex gap-2 ${
        rowShape
          ? `text-caption ${intent === 'destructive' ? 'fg-destructive' : 'fg-secondary'}`
          : 'text-xs fg-primary'
      } ${
        drawnSurface === 'tray'
          ? `${NOTICE_TRAY_SURFACE_CLASS} ${TRAY_RADIUS_BY_SHAPE[resolvedShape]}`
          : ''
      } ${
        composerShape
          ? `py-3 pr-3 ${resolvedIcon !== null ? 'pl-2' : 'pl-13'}`
          : toastShape
            ? 'py-2.75 pl-4 pr-3'
            : resolvedShape === 'settings'
              ? 'px-4 py-3'
              : resolvedShape === 'menu'
                ? 'px-2 py-0.5'
                : rowShape
                  ? ''
                  : 'px-3 py-2'
      } ${trailingActions ? 'items-center' : 'items-start'} ${className}`}
      {...rest}
    >
      <div
        className={
          resolvedShape === 'menu'
            ? 'flex min-w-0 flex-1 flex-col gap-2'
            : '@container/notice flex min-w-0 flex-1 flex-col gap-2'
        }
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <div
            className={`flex min-w-0 flex-1 basis-64 ${
              composerShape
                ? 'items-start gap-3'
                : toastShape
                  ? 'items-start gap-3'
                  : rowShape
                    ? 'items-start gap-4'
                    : 'items-start gap-2'
            }`}
          >
            {resolvedIcon !== null && (
              <span
                aria-hidden="true"
                className={`shrink-0 ${lineInset} ${
                  composerShape ? 'w-8' : 'w-4'
                } ${INTENT_ICON_CLASS[intent]}`}
              >
                <span className="flex h-lh items-center justify-center">
                  {resolvedIcon}
                </span>
              </span>
            )}
            <div
              ref={copyRef}
              className={
                detailGap === 'inline'
                  ? 'flex min-w-0 flex-1 flex-col gap-2 py-1.25'
                  : rowShape && !hasActions
                    ? 'min-w-0 flex-1'
                    : 'min-w-0 flex-1 py-1.25'
              }
              {...(live && liveRegionScope === 'content'
                ? {
                    role: resolvedRole,
                    'aria-live':
                      resolvedRole === 'alert' ? 'assertive' : 'polite',
                  }
                : {})}
            >
              {title !== undefined && titleLayout === 'stacked' ? (
                <div className="text-pretty" data-notice-title-layout="stacked">
                  <div className="font-medium fg-primary">{title}</div>
                  <div
                    className={`mt-0.5 ${toastShape ? 'fg-secondary' : 'fg-tertiary'}`}
                  >
                    {copy}
                  </div>
                </div>
              ) : title !== undefined ? (
                <div className="text-pretty">
                  <span className="font-medium fg-primary">
                    {title}
                    {titleNeedsStop(title) && '.'}
                  </span>{' '}
                  <span className="fg-tertiary">{copy}</span>
                </div>
              ) : (
                <div className="text-pretty">{copy}</div>
              )}
              {detail !== undefined && (
                <div
                  role={announceDetail ? 'alert' : undefined}
                  className={
                    detailGap === 'inline'
                      ? 'text-pretty fg-tertiary empty:hidden'
                      : 'mt-0.5 text-pretty fg-tertiary'
                  }
                >
                  {detailCopy}
                </div>
              )}
            </div>
          </div>
          {hasActions && (
            <div
              data-notice-actions={actionsPlacement}
              className={
                trailingActions
                  ? `ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 @max-sm/notice:ml-0 @max-sm/notice:basis-full @max-sm/notice:justify-start ${
                      resolvedIcon === null
                        ? ''
                        : composerShape
                          ? '@max-sm/notice:pl-11'
                          : toastShape
                            ? '@max-sm/notice:pl-7'
                            : '@max-sm/notice:pl-6'
                    } ${onDismiss ? NARROW_UNDER_DISMISS : pullControlsIn ? '-mr-1' : ''}`
                  : `flex min-w-0 max-w-full basis-full flex-wrap items-center gap-2 ${onDismiss ? NARROW_UNDER_DISMISS : ''} ${
                      resolvedIcon === null
                        ? ''
                        : composerShape
                          ? 'pl-11'
                          : toastShape
                            ? 'pl-7'
                            : 'pl-6'
                    }`
              }
            >
              {actionNodes}
            </div>
          )}
        </div>
      </div>
      {onDismiss && (
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          onClick={onDismiss}
          disabled={dismissDisabled}
          aria-label={dismissLabel}
          aria-labelledby={dismissLabelledBy}
          data-testid={dismissTestId}
          className={toastShape ? 'mt-px' : pullControlsIn ? '-mr-1' : ''}
        >
          <CloseMediumIcon size="sm" aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
