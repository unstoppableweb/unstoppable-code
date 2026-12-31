'use client';

import type { JSX, ReactNode, Ref } from 'react';
import {
  Badge,
  Button,
  SettingsMarkLabel,
  SettingsRowsRow,
  Surface,
} from '@canopy/ui-shared/components';
import {
  KeyIcon,
  MessagesSquare,
  Workflow,
} from '@canopy/ui-shared/icons/AppIcons';
import { withPrivacyClass } from '../account/privacy-class';
import {
  WEBHOOK_ADD_LABEL,
  WEBHOOK_MANAGE_LABEL,
} from './workflow-webhook-copy';

export type WebhookTypeKind = 'message' | 'workflow';

function TypeMark({ kind }: { readonly kind: WebhookTypeKind }): JSX.Element {
  return kind === 'message' ? (
    <MessagesSquare size="md" aria-hidden="true" />
  ) : (
    <Workflow size="md" aria-hidden="true" />
  );
}

export function WebhookAddButton({
  ref,
  onClick,
  testId,
  disabled = false,
}: {
  readonly ref?: Ref<HTMLButtonElement>;
  readonly onClick: () => void;
  readonly testId: string;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <Button
      ref={ref}
      size="compact"
      variant="outline"
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      {WEBHOOK_ADD_LABEL}
    </Button>
  );
}

export function WebhookTypeRow({
  kind,
  title,
  description,
  action,
  testIdPrefix,
  children,
}: {
  readonly kind: WebhookTypeKind;
  readonly title: string;
  readonly description: string;
  readonly action: ReactNode;
  readonly testIdPrefix: string;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <SettingsRowsRow
      dataTestId={`${testIdPrefix}-row`}
      label={
        <SettingsMarkLabel
          mark={<TypeMark kind={kind} />}
          title={title}
          subtitle={
            <span data-testid={`${testIdPrefix}-description`}>
              {description}
            </span>
          }
        />
      }
      control={action}
    >
      {children}
    </SettingsRowsRow>
  );
}

export function WebhookItems({
  testId,
  children,
}: {
  readonly testId: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="pl-8">
      <Surface
        variant="subtle"
        corner="8"
        className="flex flex-col"
        data-testid={testId}
      >
        {children}
      </Surface>
    </div>
  );
}

export function WebhookItemRow({
  kind,
  title,
  privateTitle = false,
  meta,
  badge,
  onManage,
  testIdPrefix,
  privacy,
  children,
}: {
  readonly kind: 'token' | 'workflow';
  readonly title: string;
  readonly privateTitle?: boolean;
  readonly meta: string;
  readonly badge?: {
    readonly label: string;
    readonly tone: 'success' | 'warning' | 'neutral';
  };
  readonly onManage: () => void;
  readonly testIdPrefix: string;
  readonly privacy: { readonly blockClassName: string };
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <div
      className="flex flex-col gap-2 px-3 py-2"
      data-testid={`${testIdPrefix}`}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span aria-hidden="true" className="flex shrink-0 fg-secondary">
          {kind === 'token' ? (
            <KeyIcon size="sm" aria-hidden="true" />
          ) : (
            <Workflow size="sm" aria-hidden="true" />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={withPrivacyClass(
                'truncate text-xs font-medium fg-primary',
                privateTitle ? privacy.blockClassName : '',
              )}
              title={title}
            >
              {title}
            </span>
            {badge === undefined ? null : (
              <Badge tone={badge.tone} data-testid={`${testIdPrefix}-state`}>
                {badge.label}
              </Badge>
            )}
          </span>
          <span
            className={withPrivacyClass(
              'truncate text-caption fg-secondary',
              privacy.blockClassName,
            )}
            data-testid={`${testIdPrefix}-meta`}
          >
            {meta}
          </span>
        </span>
        <Button
          size="compact"
          variant="ghost"
          onClick={onManage}
          data-testid={`${testIdPrefix}-manage`}
        >
          {WEBHOOK_MANAGE_LABEL}
        </Button>
      </div>
      {children}
    </div>
  );
}
