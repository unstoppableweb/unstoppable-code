'use client';

import type { JSX, MouseEvent } from 'react';
import {
  Button,
  Skeleton,
  sidebarNavIconClassName,
  sidebarNavItemClassName,
} from '@canopy/ui-shared/components';
import { AttentionDot } from '@canopy/ui-shared/components/settings/AttentionDot';
import { SidebarPageNavGroup } from '../../sidebar';
import type { SettingsLinkComponent } from '../host';
import type { OrganizationSettingsNavModel } from '@canopy/protocol/settings';
import {
  canEditOrg,
  visibleOrganizationSettingsSubtabs,
} from '@canopy/protocol/settings/organization-permissions';
import {
  organizationNavGroups,
  type SettingsNavGroup,
  type SettingsNavNoteAction,
  type SettingsNavRow,
} from './settings-nav-model';

const NOTE_ACTION_LABEL: Record<SettingsNavNoteAction, string> = {
  retry: 'Try again',
  signIn: 'Log in',
};

const ROW_CLASSNAME_SUFFIX = 'text-left pointer-coarse:min-h-11';

function RowContent({
  row,
  selected,
  testIdPrefix,
}: {
  readonly row: SettingsNavRow;
  readonly selected: boolean;
  readonly testIdPrefix: string;
}): JSX.Element {
  const Icon = row.icon;
  return (
    <>
      <span className={sidebarNavIconClassName(selected)}>
        <Icon size={16} />
      </span>
      {row.attention ? (
        <AttentionDot
          label="Billing needs attention"
          testId={`${testIdPrefix}${row.key}-attention-dot`}
        >
          {row.label}
        </AttentionDot>
      ) : (
        <span className="min-w-0 truncate">{row.label}</span>
      )}
    </>
  );
}

export interface SettingsNavRowLinkProps {
  readonly row: SettingsNavRow;
  readonly selected: boolean;
  readonly LinkComponent: SettingsLinkComponent;
  readonly onNavigate?: (row: SettingsNavRow, event: MouseEvent) => void;
  readonly testIdPrefix: string;
}

export function SettingsNavRowLink({
  row,
  selected,
  LinkComponent,
  onNavigate,
  testIdPrefix,
}: SettingsNavRowLinkProps): JSX.Element {
  const testId = `${testIdPrefix}${row.key}`;
  if (row.disabled) {
    return (
      <span
        role="link"
        aria-disabled="true"
        aria-current={selected ? 'page' : undefined}
        data-testid={testId}
        data-disabled="true"
        data-sidebar-nav-row=""
        className={`${sidebarNavItemClassName(selected)} ${ROW_CLASSNAME_SUFFIX} cursor-not-allowed opacity-50`}
      >
        <RowContent row={row} selected={selected} testIdPrefix={testIdPrefix} />
      </span>
    );
  }
  return (
    <LinkComponent
      href={row.href}
      aria-current={selected ? 'page' : undefined}
      data-testid={testId}
      data-sidebar-nav-row=""
      className={`${sidebarNavItemClassName(selected)} ${ROW_CLASSNAME_SUFFIX}`}
      onClick={(event) => onNavigate?.(row, event)}
    >
      <RowContent row={row} selected={selected} testIdPrefix={testIdPrefix} />
    </LinkComponent>
  );
}

export interface SettingsNavGroupsProps {
  readonly groups: readonly SettingsNavGroup<string>[];
  readonly currentKey: string | null;
  readonly LinkComponent: SettingsLinkComponent;
  readonly onNavigate?: (row: SettingsNavRow, event: MouseEvent) => void;
  readonly testIdPrefix: string;
  readonly noteActions?: Partial<Record<SettingsNavNoteAction, () => void>>;
  readonly loading?: boolean;
  readonly loadingOrganization?: Pick<
    OrganizationSettingsNavModel,
    'viewerRole' | 'isPersonal'
  > | null;
}

function loadingSampleGroups(
  organization: SettingsNavGroupsProps['loadingOrganization'],
): SettingsNavGroup[] {
  const personal = organization?.isPersonal === true;
  const viewerRole = organization?.viewerRole ?? 'MEMBER';
  const admin = canEditOrg(viewerRole);
  const settingsSubtabs = visibleOrganizationSettingsSubtabs({
    viewerRole,
    personal,
    lapsed: false,
    billingEnabled: false,
    canViewUsageStats: admin,
    externalAgentsPolicy: false,
  });
  const tabs: OrganizationSettingsNavModel['visibleTabs'] = personal
    ? []
    : admin
      ? ['members', 'groups', 'projects', 'memory']
      : ['members', 'groups', 'projects'];
  return organizationNavGroups({
    id: 'loading',
    name: '',
    visibleTabs: settingsSubtabs.length > 0 ? [...tabs, 'settings'] : tabs,
    disabledTabs: [],
    billingNeedsAttention: false,
    settingsSubtabs,
  });
}

function GroupNote({
  group,
  onAction,
  testIdPrefix,
}: {
  readonly group: SettingsNavGroup<string>;
  readonly onAction: (() => void) | undefined;
  readonly testIdPrefix: string;
}): JSX.Element {
  return (
    <p
      className="px-2 pt-1 text-xs text-pretty fg-tertiary"
      data-testid={`${testIdPrefix}group-${group.id}-note`}
    >
      {group.note}
      {group.noteAction === undefined || onAction === undefined ? null : (
        <>
          {' '}
          <Button
            variant="link"
            data-settings-control="link"
            data-testid={`${testIdPrefix}group-${group.id}-note-action`}
            onClick={onAction}
          >
            {NOTE_ACTION_LABEL[group.noteAction]}
          </Button>
        </>
      )}
    </p>
  );
}

export function SettingsNavGroups({
  groups,
  currentKey,
  LinkComponent,
  onNavigate,
  testIdPrefix,
  noteActions,
  loading = false,
  loadingOrganization = null,
}: SettingsNavGroupsProps): JSX.Element {
  if (loading)
    return (
      <Skeleton loading label="Loading settings">
        <SettingsNavGroups
          groups={loadingSampleGroups(loadingOrganization)}
          currentKey={null}
          LinkComponent={LinkComponent}
          testIdPrefix={`${testIdPrefix}loading-`}
        />
      </Skeleton>
    );
  return (
    <>
      {groups.map((group) => (
        <SidebarPageNavGroup
          key={group.id}
          label={group.label}
          ariaLabel={group.ariaLabel}
          testId={`${testIdPrefix}group-${group.id}`}
        >
          {group.rows.map((row) => (
            <SettingsNavRowLink
              key={row.key}
              row={row}
              selected={row.key === currentKey}
              LinkComponent={LinkComponent}
              onNavigate={onNavigate}
              testIdPrefix={testIdPrefix}
            />
          ))}
          {group.note === undefined ? null : (
            <GroupNote
              group={group}
              onAction={
                group.noteAction === undefined
                  ? undefined
                  : noteActions?.[group.noteAction]
              }
              testIdPrefix={testIdPrefix}
            />
          )}
        </SidebarPageNavGroup>
      ))}
    </>
  );
}
