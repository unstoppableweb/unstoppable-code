'use client';

import { useId, type JSX, type ReactNode } from 'react';
import { CloseMediumIcon } from '../icons/AppIcons';
import { BusyLabel } from '../primitives/BusyLabel';
import { Button } from '../primitives/Button';
import { ComposerDrawerSection } from './ComposerDrawer';
import { Notice, NoticeButton } from '../primitives/Notice';

export type OnboardingTipPlacement = 'inline' | 'composer';

export interface OnboardingTipAction {
  readonly label: ReactNode;
  readonly onClick: () => void;
  readonly testId?: string;
  readonly ariaLabel?: string;
  readonly busy?: boolean;
  readonly busyText?: string;
  readonly variant?: 'primary' | 'secondary';
}

export interface OnboardingTipProps {
  readonly placement: OnboardingTipPlacement;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly children: ReactNode;
  readonly action?: OnboardingTipAction;
  readonly onDismiss: () => void;
  readonly appearance?: 'drawer' | 'notice';
  readonly dismissLabel?: string | null;
  readonly dismissAriaLabel?: string;
  readonly truncate?: boolean;
  readonly progress?: string;
  readonly announce?: boolean;
  readonly className?: string;
  readonly 'data-testid'?: string;
  readonly [dataAttribute: `data-${string}`]: string | undefined;
}

export function OnboardingTip({
  placement,
  icon,
  title,
  children,
  action,
  onDismiss,
  appearance = 'drawer',
  dismissLabel = 'Got it',
  dismissAriaLabel = 'Dismiss tip',
  truncate = false,
  announce = false,
  progress,
  className = '',
  'data-testid': testId,
  ...dataAttributes
}: OnboardingTipProps): JSX.Element {
  const titleId = useId();
  const gotIt =
    dismissLabel === null ? null : (
      <Button
        variant="secondary"
        size="sm"
        onClick={onDismiss}
        data-testid={testId ? `${testId}-got-it` : undefined}
      >
        {dismissLabel}
      </Button>
    );
  const verb = action ? (
    <Button
      variant={action.variant ?? 'secondary'}
      size="sm"
      aria-label={action.ariaLabel}
      aria-busy={action.busy || undefined}
      aria-disabled={action.busy || undefined}
      onClick={(): void => {
        if (action.busy) return;
        action.onClick();
      }}
      data-testid={action.testId}
    >
      <BusyLabel busy={action.busy === true} busyText={action.busyText}>
        {action.label}
      </BusyLabel>
    </Button>
  ) : null;
  const close = (
    <Button
      variant="ghost"
      size="sm"
      iconOnly
      aria-label={dismissAriaLabel}
      onClick={onDismiss}
      data-testid={testId ? `${testId}-dismiss` : undefined}
    >
      <CloseMediumIcon size={16} aria-hidden="true" />
    </Button>
  );
  const glyph = (
    <span
      aria-hidden="true"
      className="flex h-5 w-5 shrink-0 items-center justify-center fg-tertiary"
    >
      {icon}
    </span>
  );
  const copy = (
    <div className="min-w-0 flex-1">
      <div
        id={titleId}
        className={`font-medium fg-primary ${truncate ? 'truncate' : 'text-balance'}`}
      >
        {title}
      </div>
      <div
        className={`mt-0.5 fg-secondary ${truncate ? 'truncate' : 'text-pretty'}`}
      >
        {children}
      </div>
    </div>
  );

  if (placement === 'composer' && appearance === 'notice') {
    return (
      <Notice
        intent="neutral"
        icon={icon}
        title={title}
        actions={
          <>
            {action ? (
              <NoticeButton
                variant={action.variant ?? 'secondary'}
                aria-label={action.ariaLabel}
                busy={action.busy}
                busyLabel={action.busyText}
                aria-disabled={action.busy || undefined}
                onClick={(): void => {
                  if (!action.busy) action.onClick();
                }}
                data-testid={action.testId}
              >
                {action.label}
              </NoticeButton>
            ) : null}
            {dismissLabel === null ? null : (
              <NoticeButton
                variant="secondary"
                onClick={onDismiss}
                data-testid={testId ? `${testId}-got-it` : undefined}
              >
                {dismissLabel}
              </NoticeButton>
            )}
          </>
        }
        onDismiss={onDismiss}
        dismissLabel="Dismiss tip"
        dismissTestId={testId ? `${testId}-dismiss` : undefined}
        className={className}
        data-testid={testId}
        data-onboarding-tip-placement="notice"
      >
        {children}
      </Notice>
    );
  }

  if (placement === 'composer') {
    return (
      <ComposerDrawerSection
        {...dataAttributes}
        role={announce ? 'status' : 'note'}
        aria-live={announce ? 'polite' : undefined}
        aria-labelledby={titleId}
        data-testid={testId}
        data-onboarding-tip-placement="composer"
        className={className}
      >
        <div className="flex min-w-0 items-center gap-1.5 py-1 pl-1 text-xs">
          <span
            aria-hidden="true"
            className="flex w-6 shrink-0 justify-center fg-tertiary"
          >
            {icon}
          </span>
          {copy}
          <div className="flex shrink-0 items-center gap-1">
            {verb ?? gotIt}
            {close}
          </div>
        </div>
      </ComposerDrawerSection>
    );
  }

  return (
    <div
      {...dataAttributes}
      role={announce ? 'status' : 'note'}
      aria-live={announce ? 'polite' : undefined}
      aria-labelledby={titleId}
      data-testid={testId}
      data-onboarding-tip-placement="inline"
      className={`relative flex items-start gap-2.5 rounded-xl bg-secondary py-3 pl-3.5 pr-11 text-xs shadow-xs ring-[length:var(--border-hairline)] ring-line-secondary ${className}`}
    >
      {glyph}
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        {copy}
        {gotIt !== null || verb !== null ? (
          <div className="flex flex-wrap items-center gap-2">
            {gotIt}
            {verb}
            {progress === undefined ? null : (
              <span
                className="ml-auto fg-tertiary"
                data-testid={testId ? `${testId}-progress` : undefined}
              >
                {progress}
              </span>
            )}
          </div>
        ) : null}
      </div>
      <div className="absolute top-2 right-2">{close}</div>
    </div>
  );
}
