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

/**
 * The shared groups: the viewer's account, and an organization's setup
 * pages. Its Timeline, Statistics and Digests are things to read, not
 * settings (CAN-8439): the app's organization switcher opens them, and
 * their routes still open. Hosts may add their own groups (web adds Admin;
 * desktop places its local settings groups after the organization).
 */
export type SettingsNavGroupId = 'account' | 'organization';

export interface SettingsNavRow {
  /** Stable, group-prefixed identity, e.g. `account-security`. */
  readonly key: string;
  readonly label: string;
  readonly icon: SettingsNavIcon;
  /** Where the row links. */
  readonly href: string;
  /** Blocked rows are shown but inert. Takes precedence over `attention`. */
  readonly disabled: boolean;
  /** Billing needs the viewer's action. */
  readonly attention: boolean;
}

export interface SettingsNavGroup<Id extends string = SettingsNavGroupId> {
  readonly id: Id;
  /**
   * The visible group heading. `null` for the scope's own rows, which sit
   * directly under the scope picker that names them.
   */
  readonly label: string | null;
  /** The group's accessible name, visible heading or not. */
  readonly ariaLabel: string;
  readonly rows: readonly SettingsNavRow[];
  /** A muted line under the rows, such as who manages the rest. */
  readonly note?: string;
  /** What the note offers; drawn only when the host can do it. */
  readonly noteAction?: SettingsNavNoteAction;
}

/** A way out the rail can offer beside a group's note. */
export type SettingsNavNoteAction = 'retry' | 'signIn';

/** The Settings page row prefix; the page is the rest of the key. */
const SETTINGS_SUBTAB_ROW_PREFIX = 'organization-settings-';

/**
 * Organization rows in rail order: its pages, with the Settings pages split
 * around them so identity (General) leads and the commercial pages close.
 */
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

/** The pages to read, in the scope switcher's order. */
const ORGANIZATION_READING_TABS: readonly OrganizationSettingsNavTab[] = [
  'feed',
  'statistics',
  'digests',
];

/**
 * An organization's pages to read (Timeline, Statistics, Digests) that the
 * viewer gets. No group draws them: they open in the main window from the
 * scope switcher (CAN-8439), and a rail search lists them so their names
 * still find them. Your own Digests stand in for Personal's.
 */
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

/**
 * An organization's group: its setup pages, or none when it has no rows
 * (Personal without its AI gateway page).
 */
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
  // A host that has not resolved the Settings pages yet keeps one row.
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
          // Personal goes by "Personal", as the picker shows it.
          ariaLabel:
            organization.isPersonal === true ? 'Personal' : organization.name,
          rows,
        },
      ];
}

/**
 * The single-scope rail's shared groups (see `settingsRailModel`): the
 * account's pages, or the browsed organization's setup pages. Visibility follows each destination's own page guard; it is
 * display policy, never an authorization boundary. `model.adminVisible` is
 * read by hosts that append Admin.
 */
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

/** The rail row key for one of your account's pages. */
export function accountNavRowKey(page: string): string {
  return `${ACCOUNT_ROW_PREFIX}${page}`;
}

/**
 * The account page a rail row opens, from its key, or `null` for any other
 * row. Desktop search files a page's settings under that page's id.
 */
export function accountNavPageForRowKey(key: string): string | null {
  return key.startsWith(ACCOUNT_ROW_PREFIX)
    ? key.slice(ACCOUNT_ROW_PREFIX.length)
    : null;
}

/** The account's rows, as the flags show them. */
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

/**
 * The logical row a pathname (optionally carrying its query) belongs to
 * among the shared groups, before checking that the row is visible. Hosts
 * with extra groups resolve their own paths first and fall back to this.
 */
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

/**
 * The one row current for a route, or `null`. A hidden, unknown, or
 * foreign-organization destination selects nothing rather than falling back
 * to a root row. A Settings page the viewer does not get shows the first one
 * they do (the page falls back the same way), so that row is selected.
 */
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
