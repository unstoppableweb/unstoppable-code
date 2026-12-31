import type { ComponentType } from 'react';
import type {
  OrganizationSettingsNavModel,
  OrganizationSettingsNavTab,
  OrganizationSettingsSubtab,
  SettingsNavModel,
} from '@canopy/protocol/settings';
import {
  accountNavItem,
  matchAccountNavKey,
  visibleAccountNavItems,
} from './account-nav-items';
import {
  organizationSettingsSubtabHref,
  organizationSettingsSubtabItem,
  teamNavItem,
} from './organization-nav-items';
import { parseSettingsPathname, pathSegments } from './settings-path';

export type SettingsNavIcon = ComponentType<{ size?: number }>;

export type SettingsNavGroupId = 'account' | 'organization';

export interface SettingsNavRow {
  readonly key: string;
  readonly label: string;
  readonly icon: SettingsNavIcon;
  readonly href: string;
  readonly disabled: boolean;
  readonly attention: boolean;
}

export interface SettingsNavGroup<Id extends string = SettingsNavGroupId> {
  readonly id: Id;
  readonly label: string | null;
  readonly ariaLabel: string;
  readonly rows: readonly SettingsNavRow[];
  readonly note?: string;
  readonly noteAction?: SettingsNavNoteAction;
}

export type SettingsNavNoteAction = 'retry' | 'signIn';

const SETTINGS_SUBTAB_ROW_PREFIX = 'organization-settings-';

const ORGANIZATION_ROW_ORDER: readonly (
  | { readonly tab: OrganizationSettingsNavTab }
  | { readonly subtab: OrganizationSettingsSubtab }
)[] = [
  { subtab: 'general' },
  { tab: 'members' },
  { tab: 'groups' },
  { tab: 'projects' },
  { subtab: 'project-defaults' },
  { tab: 'memory' },
  { tab: 'transcripts' },
  { subtab: 'policies' },
  { subtab: 'integrations' },
  { subtab: 'usage' },
  { subtab: 'ai-gateway' },
  { subtab: 'billing' },
];

function organizationTabRow(
  organization: OrganizationSettingsNavModel,
  tab: OrganizationSettingsNavTab,
): SettingsNavRow {
  const item = teamNavItem(tab);
  return {
    key: `organization-${tab}`,
    label: item.label,
    icon: item.icon,
    href: item.href(organization.id),
    disabled: organization.disabledTabs.includes(tab),
    attention: false,
  };
}

const ORGANIZATION_READING_TABS: readonly OrganizationSettingsNavTab[] = [
  'feed',
  'statistics',
  'digests',
];

export function organizationReadingRows(
  organization: OrganizationSettingsNavModel,
  account: SettingsNavModel['account'],
): SettingsNavRow[] {
  const visible = new Set(organization.visibleTabs);
  const rows = ORGANIZATION_READING_TABS.filter(
    (tab) => tab !== 'digests' && visible.has(tab),
  ).map((tab) => organizationTabRow(organization, tab));
  if (organization.isPersonal === true) {
    if (account.digestsEnabled) {
      const item = accountNavItem('digests');
      rows.push({
        key: accountNavRowKey('digests'),
        label: item.label,
        icon: item.icon,
        href: item.href,
        disabled: false,
        attention: false,
      });
    }
  } else if (visible.has('digests')) {
    rows.push(organizationTabRow(organization, 'digests'));
  }
  return rows;
}

export function organizationNavGroups(
  organization: OrganizationSettingsNavModel,
): SettingsNavGroup[] {
  const visible = new Set(organization.visibleTabs);
  const subtabs = visible.has('settings') ? organization.settingsSubtabs : [];
  const settingsDisabled = organization.disabledTabs.includes('settings');
  const rows: SettingsNavRow[] = [];
  for (const entry of ORGANIZATION_ROW_ORDER) {
    if ('tab' in entry) {
      if (visible.has(entry.tab))
        rows.push(organizationTabRow(organization, entry.tab));
      continue;
    }
    if (subtabs === undefined || !subtabs.includes(entry.subtab)) continue;
    const item = organizationSettingsSubtabItem(entry.subtab);
    const attention =
      !settingsDisabled &&
      entry.subtab === 'billing' &&
      organization.billingNeedsAttention;
    rows.push({
      key: `${SETTINGS_SUBTAB_ROW_PREFIX}${entry.subtab}`,
      label: item.label,
      icon: item.icon,
      href: organizationSettingsSubtabHref(organization.id, entry.subtab),
      disabled: settingsDisabled,
      attention,
    });
  }
  if (subtabs === undefined && visible.has('settings'))
    rows.push({
      ...organizationTabRow(organization, 'settings'),
      attention: !settingsDisabled && organization.billingNeedsAttention,
    });

  return rows.length === 0
    ? []
    : [
        {
          id: 'organization',
          label: null,
          ariaLabel:
            organization.isPersonal === true ? 'Personal' : organization.name,
          rows,
        },
      ];
}

export function buildSettingsNavGroups(
  model: SettingsNavModel,
): readonly SettingsNavGroup[] {
  if (model.organization !== null)
    return organizationNavGroups(model.organization);
  return [
    {
      id: 'account',
      label: null,
      ariaLabel: 'Account',
      rows: accountNavRows(model.account),
    },
  ];
}

const ACCOUNT_ROW_PREFIX = 'account-';

export function accountNavRowKey(page: string): string {
  return `${ACCOUNT_ROW_PREFIX}${page}`;
}

export function accountNavPageForRowKey(key: string): string | null {
  return key.startsWith(ACCOUNT_ROW_PREFIX)
    ? key.slice(ACCOUNT_ROW_PREFIX.length)
    : null;
}

export function accountNavRows(
  flags: SettingsNavModel['account'],
): SettingsNavRow[] {
  return visibleAccountNavItems(flags).map((item) => ({
    key: accountNavRowKey(item.key),
    label: item.label,
    icon: item.icon,
    href: item.href,
    disabled: false,
    attention: false,
  }));
}

export function settingsNavLogicalRowKey(
  pathname: string | null | undefined,
  organizationId: string | null,
): string | null {
  const [root, second] = pathSegments(pathname);
  if (root === 'account') {
    const key = matchAccountNavKey(pathname);
    return key === null ? null : `account-${key}`;
  }
  if (root === 'organization') {
    if (second === undefined || organizationId === null) return null;
    const route = parseSettingsPathname(pathname);
    if (
      route?.scope === 'organization' &&
      route.organizationId === organizationId &&
      route.page === 'settings'
    )
      return `${SETTINGS_SUBTAB_ROW_PREFIX}${route.subtab ?? 'general'}`;
    return route?.scope === 'organization' &&
      route.organizationId === organizationId
      ? `organization-${route.page}`
      : null;
  }
  return null;
}

export function selectSettingsNavRow(
  groups: readonly SettingsNavGroup<string>[],
  pathname: string | null | undefined,
  organizationId: string | null,
  logicalKey: (
    pathname: string | null | undefined,
    organizationId: string | null,
  ) => string | null = settingsNavLogicalRowKey,
): string | null {
  const key = logicalKey(pathname, organizationId);
  if (key === null) return null;
  const rows = groups.flatMap((group) => group.rows);
  if (rows.some((row) => row.key === key)) return key;
  if (!key.startsWith(SETTINGS_SUBTAB_ROW_PREFIX)) return null;
  return (
    rows.find((row) => row.key.startsWith(SETTINGS_SUBTAB_ROW_PREFIX))?.key ??
    rows.find((row) => row.key === 'organization-settings')?.key ??
    null
  );
}
