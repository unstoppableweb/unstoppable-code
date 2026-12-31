'use client';

import { useId, type JSX, type ReactNode } from 'react';
import {
  Badge,
  FieldError,
  ProviderRowLabel,
  ProviderStatusDot,
  SettingsRowsRow,
  type ProviderStatusDotTone,
  type SettingsRowsRowProps,
} from '@canopy/ui-shared/components';

export interface ProviderSourceRowOutcome {
  readonly text: ReactNode;
  readonly testId?: string;
}

export interface ProviderSourceRowProps {
  readonly icon?: ReactNode;
  readonly name: ReactNode;
  readonly status?: ProviderStatusDotTone;
  readonly statusLabel?: string;
  readonly statusTestId?: string;
  readonly badge?: string;
  readonly description?: ReactNode;
  readonly outcome?: ProviderSourceRowOutcome;
  readonly unavailable?: boolean;
  readonly error?: string;
  readonly errorTestId?: string;
  readonly control?: ReactNode;
  readonly children?: ReactNode;
  readonly contentGap?: SettingsRowsRowProps['contentGap'];
  readonly dataTestId?: string;
}

function rowMarkers({
  status,
  statusLabel,
  statusTestId,
  badge,
  badgeTestId,
}: {
  readonly status: ProviderStatusDotTone | undefined;
  readonly statusLabel: string | undefined;
  readonly statusTestId: string | undefined;
  readonly badge: string | undefined;
  readonly badgeTestId: string | undefined;
}): JSX.Element | undefined {
  if (status === undefined && badge === undefined) return undefined;
  return (
    <>
      {status !== undefined && (
        <ProviderStatusDot
          tone={status}
          {...(statusLabel !== undefined ? { label: statusLabel } : {})}
          {...(statusTestId !== undefined
            ? { 'data-testid': statusTestId }
            : {})}
        />
      )}
      {badge !== undefined && (
        <Badge
          {...(badgeTestId !== undefined ? { 'data-testid': badgeTestId } : {})}
        >
          {badge}
        </Badge>
      )}
    </>
  );
}

function rowDescription({
  description,
  outcome,
  error,
  errorTestId,
  errorId,
}: Pick<
  ProviderSourceRowProps,
  'description' | 'outcome' | 'error' | 'errorTestId'
> & { readonly errorId: string }): ReactNode {
  if (outcome === undefined && error === undefined) return description;
  return (
    <span className="flex flex-col gap-0.5">
      {outcome !== undefined && (
        <span data-testid={outcome.testId} className="fg-primary">
          {outcome.text}
        </span>
      )}
      {description !== undefined && (
        <span className={outcome !== undefined ? 'fg-tertiary' : undefined}>
          {description}
        </span>
      )}
      {error !== undefined && (
        <FieldError
          id={errorId}
          announce
          {...(errorTestId !== undefined ? { 'data-testid': errorTestId } : {})}
        >
          {error}
        </FieldError>
      )}
    </span>
  );
}

export function ProviderSourceRow({
  icon,
  name,
  status,
  statusLabel,
  statusTestId,
  badge,
  description,
  outcome,
  unavailable = false,
  error,
  errorTestId,
  control,
  children,
  contentGap,
  dataTestId,
}: ProviderSourceRowProps): JSX.Element {
  const errorId = useId();
  return (
    <SettingsRowsRow
      label={
        <ProviderRowLabel
          icon={
            unavailable && icon !== undefined ? (
              <span className="flex fg-tertiary">{icon}</span>
            ) : (
              icon
            )
          }
          name={
            unavailable ? <span className="fg-tertiary">{name}</span> : name
          }
          status={rowMarkers({
            status: unavailable ? undefined : status,
            statusLabel,
            statusTestId,
            badge,
            badgeTestId:
              dataTestId !== undefined ? `${dataTestId}-badge` : undefined,
          })}
        />
      }
      description={rowDescription({
        description,
        outcome,
        error,
        errorTestId,
        errorId,
      })}
      control={control}
      {...(contentGap !== undefined ? { contentGap } : {})}
      {...(dataTestId !== undefined ? { dataTestId } : {})}
    >
      {children}
    </SettingsRowsRow>
  );
}
