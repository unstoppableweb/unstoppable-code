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

// ---------------------------------------------------------------------------
// The rows of Settings → Connections → Webhooks and of a workflow's Trigger
// tab (approved UX, December 5, 2026). Two kinds of row:
//
// - A type row (Message webhooks, Workflow webhooks): its mark, its title
//   and what it does, and Add on the trailing edge. Both type rows are built
//   here so they share the mark column, spacing and the Add button.
// - Its defined webhooks, beneath it: a compact inset group on the subtle
//   surface, each row with a smaller unframed icon, smaller metadata and a
//   quiet Manage. Every defined webhook uses the same Manage label, including
//   a binding that needs review; its badge carries the state.
//
// Design deviation (named per DESIGN.md): Add is an `outline` compact
// button although docs/design/buttons.md keeps `outline` for an action
// beside a `primary` on a bare page surface, and a Settings row's secondary
// draws as ghost (forms.md, "Row actions are ghost buttons"). On this
// surface the approved design gives Add more emphasis than the many Manage
// buttons beneath it, so a person scanning the section finds where to create
// a webhook at once while each defined webhook's Manage stays quiet. Only the
// two type rows here use it.
// ---------------------------------------------------------------------------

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

/** A webhook type: its mark, title, what it does and Add. */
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
  /** Its defined webhooks and any notice about them. */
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

/** The inset group of a type's defined webhooks. */
export function WebhookItems({
  testId,
  children,
}: {
  readonly testId: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    // Indented under its type row's title, past the type's mark column.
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

/** One defined webhook: a token or a workflow binding. */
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
  /** Whether the title is something the person named, for replay privacy. */
  readonly privateTitle?: boolean;
  readonly meta: string;
  readonly badge?: {
    readonly label: string;
    readonly tone: 'success' | 'warning' | 'neutral';
  };
  readonly onManage: () => void;
  readonly testIdPrefix: string;
  /** The host's replay privacy classes. */
  readonly privacy: { readonly blockClassName: string };
  /** A notice about this webhook, under it. */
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
