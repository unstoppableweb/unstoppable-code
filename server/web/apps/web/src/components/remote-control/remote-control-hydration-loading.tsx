'use client';

import { LoadingIndicator } from '@canopy/ui-shared/primitives/LoadingIndicatorStyle';
import type { ReactNode } from 'react';
import { ThinkingSpinner } from '@canopy/ui-shared/components';
import {
  LOADING_PLACEHOLDER_DELAY_MS,
  useDelayedFlag,
} from '@canopy/ui-shared/lib';
import { LoadingSpinner } from '@canopy/ui-shared/primitives/LoadingSpinner';

export const REMOTE_CONTROL_HYDRATION_DELAY_MS = LOADING_PLACEHOLDER_DELAY_MS;

export function RemoteControlLoadingSpinner({
  testId,
}: {
  testId?: string;
} = {}): ReactNode {
  return (
    <LoadingSpinner
      decorative
      sizePx={12}
      dataTestId={testId ?? 'remote-control-loading-spinner'}
    />
  );
}

function StatusSpinner({
  className,
  visible = true,
}: {
  className?: string;
  visible?: boolean;
}): ReactNode {
  return (
    <span
      aria-hidden="true"
      data-testid="status-spinner"
      data-visible={visible ? 'true' : 'false'}
      className={`inline-flex${className ? ` ${className}` : ''}${
        visible ? '' : ' opacity-0'
      }`}
    >
      <ThinkingSpinner tone="accent" />
    </span>
  );
}

export function RemoteControlSectionHydrating(): ReactNode {
  const showLoader = useDelayedFlag(true, REMOTE_CONTROL_HYDRATION_DELAY_MS);
  if (!showLoader) {
    return null;
  }
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 text-xs fg-secondary"
      data-testid="remote-control-section-hydrating"
    >
      <StatusSpinner />
      <span>
        <LoadingIndicator />
      </span>
    </div>
  );
}

export const STARTING_CHAT_MESSAGE = 'Starting your chat';

export function RemoteControlProgressStatus({
  children,
  testId,
  align = 'center',
  title,
}: {
  children: ReactNode;
  testId: string;
  align?: 'start' | 'center' | 'end';
  title?: string;
}): ReactNode {
  const showSpinner = useDelayedFlag(true, REMOTE_CONTROL_HYDRATION_DELAY_MS);
  return (
    <p
      className={`${
        align === 'end'
          ? 'flex min-w-0 items-center justify-end gap-2 text-right text-s fg-secondary'
          : align === 'start'
            ? 'flex items-center justify-start gap-2 px-3 py-1 text-left text-s fg-secondary'
            : 'flex items-center justify-center gap-2 text-center text-s fg-secondary'
      }${title ? ' pointer-events-auto' : ''}`}
      data-testid={testId}
      role="status"
      aria-live="polite"
      title={title}
    >
      <StatusSpinner
        className="shrink-0 transition-opacity"
        visible={showSpinner}
      />
      <span className={align === 'end' ? 'truncate' : undefined}>
        {children}
      </span>
    </p>
  );
}
