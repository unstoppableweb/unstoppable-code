'use client';

import type { JSX, MouseEvent } from 'react';
import {
  Skeleton,
  sidebarNavIconClassName,
  sidebarNavItemClassName,
} from '@canopy/ui-shared/components';
import { AttentionDot } from '@canopy/ui-shared/components/settings/AttentionDot';
import { SidebarPageNavGroup } from '../../sidebar';
import type { SettingsLinkComponent } from '../host';
import {
  organizationNavGroups,
  type SettingsNavGroup,
  type SettingsNavRow,
} from './settings-nav-model';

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
        // Outside any truncating span: the dot overhangs its label and a
        // clipping ancestor would hide it.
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
  /** The host's link: `next/link` on web, an in-overlay link on desktop. */
  readonly LinkComponent: SettingsLinkComponent;
  /** Runs when the row is chosen, before the link navigates. */
  readonly onNavigate?: (row: SettingsNavRow, event: MouseEvent) => void;
  /** Test-id prefix: the row is `<prefix><row key>`. */
  readonly testIdPrefix: string;
}

/**
 * One hosted settings rail row: a link, or an inert row while blocked. A
 * host that mixes hosted rows into its own groups (desktop places account
 * pages beside its local tabs) draws them one at a time with this.
 */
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
  /** The one selected row key, or `null`. */
  readonly currentKey: string | null;
  /** The host's link: `next/link` on web, an in-overlay link on desktop. */
  readonly LinkComponent: SettingsLinkComponent;
  /** Runs when a row is chosen, before the link navigates. */
  readonly onNavigate?: (row: SettingsNavRow, event: MouseEvent) => void;
  /**
   * Test-id prefix for rows (`<prefix><row key>`) and groups
   * (`<prefix>group-<group id>`). Web keeps `remote-control-settings-nav-`; desktop
   * uses `settings-nav-`.
   */
  readonly testIdPrefix: string;
  /** The groups' rows are still loading: sample rows stand in for them. */
  readonly loading?: boolean;
}

/** Plain rows of an organization's shape, measured while its rows load. */
const LOADING_SAMPLE_GROUPS = organizationNavGroups({
  id: 'loading',
  name: '',
  visibleTabs: ['members', 'groups', 'projects', 'memory'],
  disabledTabs: [],
  billingNeedsAttention: false,
});

/**
 * Hosted settings rail groups: the account's pages or an organization's
 * (see `settingsRailGroups`). Hosts own the surrounding `SidebarPageNav`,
 * Back, the scope picker, and any groups of their own: web appends Admin,
 * desktop places its local settings groups below the account's.
 */
export function SettingsNavGroups({
  groups,
  currentKey,
  LinkComponent,
  onNavigate,
  testIdPrefix,
  loading = false,
}: SettingsNavGroupsProps): JSX.Element {
  if (loading)
    return (
      <Skeleton loading label="Loading settings">
        <SettingsNavGroups
          groups={LOADING_SAMPLE_GROUPS}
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
            <p className="px-2 pt-1 text-xs text-pretty fg-tertiary">
              {group.note}
            </p>
          )}
        </SidebarPageNavGroup>
      ))}
    </>
  );
}
