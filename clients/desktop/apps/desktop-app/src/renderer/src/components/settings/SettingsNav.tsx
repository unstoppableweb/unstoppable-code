import { ORCHESTRATOR_LABEL, REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useAccountProxyPageAvailable } from '@/stores/accountProxyStore';
import {
  isOllamaSupportedOnPlatform,
  isVoiceDictationPlatform,
} from '@canopy/desktop-shared/platform-capabilities';
// Canonical declaration of `SettingsSection` lives in `@canopy/desktop-shared`
// so the App Advisor action union (which targets settings sections) and the
// settings UI share a single source of truth. The renderer re-exports the
// alias from this module for backwards-compatible imports.
import type { SettingsSection as SharedSettingsSection } from '@canopy/desktop-shared/types';
import {
  AppAdvisorIcon,
  Bell2Icon,
  BranchIcon,
  BrightnessAutoIcon,
  CreditCard,
  ChatIcon,
  ClaudeIcon,
  CommandIcon,
  SpeakerIcon,
  CodeBracketsIcon,
  CodexIcon,
  InfoIcon,
  ExperimentIcon,
  FileIcon,
  Globe,
  GlobeIcon,
  GraphIcon,
  Link,
  MacbookIcon,
  CognitionIcon,
  MicIcon,
  NoteIcon,
  OllamaIcon,
  PlanModeIcon,
  PrivacyIcon,
  ResourceMonitorIcon,
  ShieldCheck,
  SkillIcon,
  SyncIcon,
  TerminalBorderedIcon,
  User,
  ProvidersIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { SIDEBAR_DEFAULT_WIDTH } from '@/stores/sidebarStore';
import { SidebarNavRow } from '@/components/sidebar/SidebarNavRow';
import { SidebarPageNav } from '@/components/sidebar/SidebarPageNav';
import { SidebarPageNavGroup } from '@canopy/ui-app/sidebar';
import {
  searchSettings,
  SettingsSearchResults,
  type SettingsSearchTab,
} from '@canopy/ui-app/sidebar';
import type {
  RailHostedIcon,
  RailHostedPage,
} from './hosted/rail-hosted-pages';
import {
  AI_CREDITS_LABEL,
  Divider,
  SearchField,
} from '@canopy/ui-shared/components';
import { useNavigationStore } from '@/stores/navigationStore';
import { SETTINGS_SEARCH_ENTRIES, settingsSectionAlias } from './catalog';
import { offeredSearchEntries } from './catalog/search-facts';
import { useSettingsSearchFacts } from './catalog/use-search-facts';
import { isShortcutEvent } from '@canopy/ui-app/find';
import { formatShortcut } from '@/lib/keyboardShortcuts';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { localPlatform } from '@/lib/local-platform';

export type SettingsSection = SharedSettingsSection;

interface SettingsNavProps {
  activeSection: SettingsSection;
  onNavigate: (section: SettingsSection) => void;
  onClose: () => void;
  codeGraphEnabled?: boolean;
  claudeSettingsAvailable?: boolean;
  /** Remote access is available in this window (flag on, local window). */
  remoteAccessEnabled?: boolean;
  width?: number;
  onResize?: (widthPx: number) => void;
  /**
   * Hosted account and organization settings are available (CAN-4386). The
   * host draws the scope picker and, for your own account, calls back with a
   * way to draw each hosted page's row, so account pages sit in the same
   * groups as the local tabs. Absent, the rail draws only local rows. It
   * also gets the search field's query: an organization's rows are the
   * host's, so the host searches them.
   */
  renderHostedRail?: (
    renderPersonalRail: PersonalRailRenderer,
    search: HostedRailSearch,
  ) => ReactNode;
  /**
   * Whether a local section is the destination. While a hosted page shows,
   * no local row is selected, so exactly one row is selected in the rail.
   */
  localSelected?: boolean;
}

/**
 * Draws one hosted page's rail row with this rail's label and icon, or
 * nothing while the account's settings do not offer that page.
 */
export type HostedRailRowRenderer = (
  page: RailHostedPage,
  label: string,
  icon: RailHostedIcon,
) => ReactNode;

/** What the rail's search field holds, for the rows the host draws. */
export interface HostedRailSearch {
  readonly query: string;
}

/** A row the host draws below the rail, for the rail's search to find. */
export interface HostedSearchTab extends SettingsSearchTab {
  /** Opens the tab, bringing the control with this test id into view. */
  readonly open: (scrollTo?: string) => void;
}

/**
 * Draws the rail's groups for your own account, given its hosted rows, the
 * host's organization rows for a search to list, and the organization
 * section to place right after You.
 */
export type PersonalRailRenderer = (
  hostedRow: HostedRailRowRenderer,
  hostedSearchTabs?: readonly HostedSearchTab[],
  organization?: ReactNode,
) => ReactNode;
interface NavItem {
  key: SettingsSection;
  label: string;
  icon: JSX.Element;
}

interface NavGroup {
  id: string;
  label: string;
  keys: readonly SettingsSection[];
}

const ALL_NAV_ITEMS: NavItem[] = [
  {
    key: 'account',
    label: 'Providers',
    // Blocks, not the person the Account page uses. The robot read too
    // small beside the other rows' icons: its body fills half of its box
    // (Daniil, 2026-11-27).
    icon: <ProvidersIcon size="sm" />,
  },
  {
    key: 'privacy',
    label: 'Privacy',
    icon: <PrivacyIcon size="sm" />,
  },
  {
    key: 'remote-access',
    label: REMOTE_CONTROL_LABEL,
    // The computer glyph of the sidebar machine picker, so both surfaces
    // read as one feature.
    icon: <MacbookIcon size="sm" />,
  },
  {
    key: 'performance',
    label: 'Advanced',
    icon: <ResourceMonitorIcon size="sm" />,
  },
  {
    key: 'code-graph',
    label: 'Code Graph',
    // Same glyph as the code graph tool blocks in chat, so the settings page
    // reads as part of that family.
    icon: <GraphIcon size="sm" />,
  },
  {
    key: 'experiments',
    label: 'Labs',
    icon: <ExperimentIcon size="sm" />,
  },
  {
    key: 'shortcuts',
    label: 'Shortcuts',
    icon: <CommandIcon size="sm" />,
  },
  {
    // Read aloud, its voices and Dictation (CAN-8467), while voice
    // features are on.
    key: 'voice',
    label: 'Voice',
    icon: <SpeakerIcon size="sm" />,
  },
  {
    key: 'display',
    label: 'Appearance',
    icon: <BrightnessAutoIcon size="sm" />,
  },
  {
    key: 'notifications',
    label: 'Notifications',
    icon: <Bell2Icon size="sm" />,
  },
  {
    key: 'approvals',
    label: 'Permissions',
    icon: <ShieldCheck size="sm" />,
  },
  {
    key: 'chat',
    label: 'Models',
    icon: <ChatIcon size="sm" />,
  },
  {
    key: 'instructions',
    label: 'Personalization',
    icon: <NoteIcon size="sm" />,
  },
  {
    key: 'memory',
    label: 'Memory',
    icon: <CognitionIcon size="sm" />,
  },
  {
    key: 'harnesses',
    label: 'Default harness',
    icon: <SyncIcon size="sm" />,
  },
  {
    key: 'app-advisor',
    label: ORCHESTRATOR_LABEL,
    icon: <AppAdvisorIcon size="sm" />,
  },
  {
    key: 'files',
    label: 'Files',
    icon: <FileIcon size="sm" />,
  },
  {
    key: 'browser',
    label: 'Browser',
    icon: <GlobeIcon size="sm" />,
  },
  {
    key: 'terminal',
    label: 'Terminal',
    icon: <TerminalBorderedIcon size="sm" />,
  },
  {
    key: 'environment',
    label: 'Environments',
    icon: <CodeBracketsIcon size="sm" />,
  },
  {
    key: 'plan-detection',
    label: 'Plan detection',
    icon: <PlanModeIcon size="sm" />,
  },
  {
    key: 'dictation',
    label: 'Dictation',
    icon: <MicIcon size="sm" />,
  },
  {
    key: 'codex',
    label: 'Codex',
    icon: <CodexIcon size="md" />,
  },
  {
    key: 'claude',
    label: 'Claude',
    icon: <ClaudeIcon size="md" />,
  },
  {
    key: 'ollama',
    label: 'Ollama',
    icon: <OllamaIcon size="md" />,
  },
  {
    key: 'account-proxy',
    label: 'Multi-account proxy',
    icon: <GlobeIcon size="sm" />,
  },
  {
    key: 'git',
    label: 'Git',
    icon: <BranchIcon size="sm" />,
  },
  {
    key: 'applications',
    label: 'Applications',
    icon: <SkillIcon size="sm" />,
  },
  {
    key: 'legal',
    label: 'About',
    icon: <InfoIcon size="sm" />,
  },
];

const NAV_GROUPS: readonly NavGroup[] = [
  {
    id: 'personal',
    label: 'Personal',
    keys: [
      'account',
      'account-proxy',
      'privacy',
      'remote-access',
      'display',
      'notifications',
      'voice',
    ],
  },
  {
    id: 'agents',
    label: 'Agents',
    keys: [
      'chat',
      'instructions',
      'memory',
      'harnesses',
      'approvals',
      'app-advisor',
      'codex',
      'claude',
      'ollama',
    ],
  },
  {
    id: 'integrations',
    label: 'Integrations',
    keys: [
      'git',
      'files',
      'browser',
      'terminal',
      'environment',
      'applications',
    ],
  },
  {
    id: 'workflow',
    label: 'Workflow',
    keys: ['shortcuts', 'dictation', 'plan-detection'],
  },
  {
    id: 'advanced',
    label: 'Advanced',
    keys: ['performance', 'code-graph', 'experiments', 'legal'],
  },
];

/**
 * The local groups when hosted account settings are available. The app
 * group, labeled "App" (Daniil, 2026-11-26), leads the rail; the hosted Account
 * and Organizations groups sit between it and Agents. Cloud account, GitHub and Linear moved to hosted Account
 * and Integrations, so `account` keeps only the LLM providers and joins
 * Agents as "Providers". `notifications` is omitted on purpose: hosted
 * Notifications carries its rows, and the overlay aliases requests for it.
 */
const HOSTED_APP_NAV_GROUP: NavGroup = {
  id: 'personal',
  label: 'App',
  keys: ['display', 'voice', 'privacy', 'remote-access'],
};

const HOSTED_TRAILING_NAV_GROUPS: readonly NavGroup[] = [
  {
    id: 'agents',
    label: 'Agents',
    keys: [
      'account',
      'account-proxy',
      'chat',
      'instructions',
      'memory',
      'harnesses',
      'approvals',
      'app-advisor',
      'codex',
      'claude',
      'ollama',
    ],
  },
  {
    id: 'integrations',
    label: 'Tools',
    keys: [
      'git',
      'files',
      'browser',
      'terminal',
      'environment',
      'applications',
    ],
  },
  {
    id: 'workflow',
    label: 'Workflow',
    keys: ['shortcuts', 'dictation', 'plan-detection'],
  },
  {
    id: 'advanced',
    label: 'Advanced',
    keys: ['performance', 'code-graph', 'experiments', 'legal'],
  },
];

const HOSTED_NAV_GROUPS: readonly NavGroup[] = [
  HOSTED_APP_NAV_GROUP,
  ...HOSTED_TRAILING_NAV_GROUPS,
];

/** Sections the hosted layout leaves out of the rail (reached by alias). */
const HOSTED_NAV_OMITTED_SECTIONS: ReadonlySet<SettingsSection> =
  new Set<SettingsSection>(['notifications']);

/** Row labels that differ in the hosted layout; key and icon stay. */
const HOSTED_NAV_LABELS: Partial<Record<SettingsSection, string>> = {
  account: 'Providers',
};

const NAV_ITEM_ORDER: readonly SettingsSection[] = NAV_GROUPS.flatMap(
  (group) => group.keys,
);

const HOSTED_NAV_ITEM_ORDER: readonly SettingsSection[] =
  HOSTED_NAV_GROUPS.flatMap((group) => group.keys);

const NAV_ITEMS_BY_KEY = new Map<SettingsSection, NavItem>(
  ALL_NAV_ITEMS.map((item) => [item.key, item]),
);

function getOrderedNavItems(): NavItem[] {
  const orderedKeys = new Set<SettingsSection>(NAV_ITEM_ORDER);
  const unorderedItemKeys = ALL_NAV_ITEMS.filter(
    (item) => !orderedKeys.has(item.key),
  ).map((item) => item.key);
  if (unorderedItemKeys.length > 0) {
    throw new Error(
      `Missing settings nav order for ${unorderedItemKeys.join(', ')}`,
    );
  }

  return NAV_ITEM_ORDER.map((key) => {
    const item = NAV_ITEMS_BY_KEY.get(key);
    if (!item) {
      throw new Error(`Missing settings nav item for ${key}`);
    }
    return item;
  });
}

/**
 * The hosted layout's items, in its order and with its labels. Every legacy
 * section must appear here unless it is deliberately omitted, so a new
 * section cannot silently drop out of the hosted rail.
 */
function getHostedOrderedNavItems(): NavItem[] {
  const legacyItems = getOrderedNavItems();
  const hostedKeys = new Set<SettingsSection>(HOSTED_NAV_ITEM_ORDER);
  const missingKeys = legacyItems
    .filter(
      (item) =>
        !hostedKeys.has(item.key) && !HOSTED_NAV_OMITTED_SECTIONS.has(item.key),
    )
    .map((item) => item.key);
  if (missingKeys.length > 0) {
    throw new Error(
      `Missing hosted settings nav order for ${missingKeys.join(', ')}`,
    );
  }

  return HOSTED_NAV_ITEM_ORDER.map((key) => {
    const item = NAV_ITEMS_BY_KEY.get(key);
    if (!item) {
      throw new Error(`Missing settings nav item for ${key}`);
    }
    const label = HOSTED_NAV_LABELS[key];
    return label === undefined ? item : { ...item, label };
  });
}

/**
 * One row of the rail: a local tab (a `SettingsSection`) or a hosted account
 * page. A hosted row shows only while the account offers its page; without
 * hosted settings it falls back to the local tab that carries the same
 * rows, when one exists.
 */
type RailEntry =
  | {
      readonly id: string;
      readonly kind: 'local';
      readonly section: SettingsSection;
      readonly label?: string;
    }
  | {
      readonly id: string;
      readonly kind: 'hosted';
      readonly page: RailHostedPage;
      readonly label: string;
      readonly icon: RailHostedIcon;
      readonly fallback?: SettingsSection;
      /** Other words search finds the page by. */
      readonly keywords?: string;
    };

interface RailGroup {
  readonly id: string;
  readonly label: string;
  readonly entries: readonly RailEntry[];
}

/**
 * The rail: your account's pages under You, then the organization the host
 * draws, then this computer's settings in App, Agents and Tools (Settings
 * IA, 2026-11-30). Sections left out of the rail stay
 * addressable (deep links, App Advisor, the palette) and their rows live on
 * the tab `SETTINGS_SECTION_RAIL_TAB` names.
 */
const YOU_RAIL_GROUP: RailGroup = {
  id: 'account',
  label: 'You',
  entries: [
    {
      id: 'account',
      kind: 'hosted',
      page: 'account',
      label: 'Account',
      icon: User,
    },
    {
      id: 'public-profile',
      kind: 'hosted',
      page: 'profile',
      label: 'Public profile',
      icon: Globe,
    },
    {
      id: 'notifications',
      kind: 'hosted',
      page: 'notifications',
      label: 'Notifications',
      icon: Bell2Icon,
      fallback: 'notifications',
    },
    {
      id: 'connections',
      kind: 'hosted',
      page: 'integrations',
      label: 'Connections',
      icon: Link,
    },
    {
      id: 'billing',
      kind: 'hosted',
      page: 'billing',
      // Drawn in the single-scope rail, and in the combined rail while
      // Personal isn't known; otherwise the combined rail lists AI Credits
      // under Personal, as organizations name their pools. It went by
      // Billing, so search still finds it by that name.
      label: AI_CREDITS_LABEL,
      keywords: 'billing payment methods invoices',
      icon: CreditCard,
    },
  ],
};

/** This computer's settings, after the organization under a labelled rule. */
const LOCAL_RAIL_GROUPS: readonly RailGroup[] = [
  {
    id: 'personal',
    label: 'App',
    entries: [
      {
        id: 'appearance',
        kind: 'local',
        section: 'display',
        label: 'Appearance',
      },
      {
        id: 'shortcuts',
        kind: 'local',
        section: 'shortcuts',
        label: 'Shortcuts',
      },
      { id: 'voice', kind: 'local', section: 'voice', label: 'Voice' },
      { id: 'privacy', kind: 'local', section: 'privacy' },
      { id: 'remote', kind: 'local', section: 'remote-access' },
      {
        id: 'advanced',
        kind: 'local',
        section: 'performance',
        label: 'Advanced',
      },
      { id: 'labs', kind: 'local', section: 'experiments' },
      // The `legal` section is the About page: the version, updates and the
      // legal notices. The key stays for deep links.
      { id: 'about', kind: 'local', section: 'legal' },
    ],
  },
  {
    id: 'agents',
    label: 'Agents',
    entries: [
      {
        id: 'providers',
        kind: 'local',
        section: 'account',
        label: 'Providers',
      },
      { id: 'models', kind: 'local', section: 'chat' },
      {
        id: 'permissions',
        kind: 'local',
        section: 'approvals',
        label: 'Permissions',
      },
      {
        id: 'personalization',
        kind: 'local',
        section: 'instructions',
        label: 'Personalization',
      },
      // "Local" tells it apart from the organization's Memory row.
      { id: 'memory', kind: 'local', section: 'memory', label: 'Local memory' },
    ],
  },
  {
    id: 'integrations',
    label: 'Tools',
    entries: [
      { id: 'git', kind: 'local', section: 'git' },
      { id: 'terminal', kind: 'local', section: 'terminal' },
      { id: 'files', kind: 'local', section: 'files' },
      { id: 'browser', kind: 'local', section: 'browser' },
      { id: 'code-graph', kind: 'local', section: 'code-graph' },
    ],
  },
];

const RAIL_GROUPS: readonly RailGroup[] = [
  YOU_RAIL_GROUP,
  ...LOCAL_RAIL_GROUPS,
];

/**
 * The rail tab that holds a section left out of the rail, so the tab stays
 * selected while that section shows. A section alias answers first; this
 * table agrees with the aliases and covers a section that has none.
 */
const SETTINGS_SECTION_RAIL_TAB: Partial<
  Record<SettingsSection, SettingsSection>
> = {
  // General is gone: a request for it shows Appearance.
  canopy: 'display',
  dictation: 'shortcuts',
  'account-proxy': 'account',
  codex: 'account',
  claude: 'account',
  ollama: 'account',
  harnesses: 'account',
  'app-advisor': 'chat',
  plugins: 'performance',
  mcp: 'performance',
  environment: 'terminal',
  applications: 'files',
  'plan-detection': 'files',
};

/** The rail tab selected while `section` shows. */
// eslint-disable-next-line react-refresh/only-export-components
export function settingsRailTab(section: SettingsSection): SettingsSection {
  return (
    settingsSectionAlias(section)?.tab ??
    SETTINGS_SECTION_RAIL_TAB[section] ??
    section
  );
}

/** A rail tab as this window offers it: its row, and how to open it. */
interface RailTab extends SettingsSearchTab {
  /** `null` for a row the host draws itself. */
  readonly row: ReactNode;
  /** Opens the tab, bringing the control with this test id into view. */
  readonly open: (scrollTo: string | undefined) => void;
  /** A hosted account page's row, not a local tab. */
  readonly hosted?: boolean;
}

/**
 * The rail while a search is under way: the tabs this window offers and the
 * settings on them whose rows it renders. An entry on a tab the rail leaves
 * out is dropped with its tab; an entry on a tab that is here is offered
 * only when its own row is (`SettingsSearchFacts`). Mounted for the search
 * only: the facts read from main.
 */
function SettingsSearchRail({
  tabs,
  query,
}: {
  readonly tabs: readonly RailTab[];
  readonly query: string;
}): JSX.Element {
  const facts = useSettingsSearchFacts();
  const entries = offeredSearchEntries(SETTINGS_SEARCH_ENTRIES, facts);
  const tabsById = new Map(tabs.map((tab) => [tab.id, tab] as const));
  const entriesById = new Map(
    entries.map((entry) => [entry.id, entry] as const),
  );
  return (
    <SettingsSearchResults
      tabs={tabs}
      matches={searchSettings(tabs, entries, query)}
      query={query}
      onOpenTab={(tab) => tabsById.get(tab.id)?.open(undefined)}
      onOpenSetting={(entry) =>
        tabsById.get(entry.tabId)?.open(entriesById.get(entry.id)?.scrollTo)
      }
      testIdPrefix="settings-"
    />
  );
}

/** One key cap, not two: a single-item list keeps `⌘K` together. */
const SETTINGS_SEARCH_SHORTCUT = [formatShortcut('⌘K', 'Ctrl K')] as const;

function isSettingsSearchShortcut(event: KeyboardEvent): boolean {
  return isShortcutEvent(event, 'k');
}

export interface VisibleNavItemsOptions {
  /** Hosted account settings are available: use the hosted layout. */
  readonly hostedLayout?: boolean;
  /** Voice features are on: the Voice tab shows (CAN-8467). */
  readonly voiceEnabled?: boolean;
}

// Exported for platform-specific settings navigation tests.
// eslint-disable-next-line react-refresh/only-export-components
export function getVisibleNavItems(
  platform: NodeJS.Platform,
  claudeSettingsAvailable = true,
  codeGraphEnabled = true,
  accountProxyAvailable = false,
  remoteAccessEnabled = false,
  options: VisibleNavItemsOptions = {},
): NavItem[] {
  const orderedItems =
    options.hostedLayout === true
      ? getHostedOrderedNavItems()
      : getOrderedNavItems();
  return orderedItems.filter((item) => {
    if (item.key === 'code-graph') return codeGraphEnabled;
    // Offered whenever the flag is on, also while the proxy is turned off.
    if (item.key === 'account-proxy') return accountProxyAvailable;
    if (item.key === 'remote-access') return remoteAccessEnabled;
    if (item.key === 'voice') return options.voiceEnabled === true;
    if (item.key === 'dictation') {
      return isVoiceDictationPlatform(platform);
    }
    // Ollama visibility flows through the shared platform-support predicate so
    // renderer, preload, and main agree. Visible on macOS and Windows; hidden
    // on unsupported desktop platforms.
    if (item.key === 'ollama') {
      return isOllamaSupportedOnPlatform();
    }
    if (item.key === 'claude') {
      return claudeSettingsAvailable;
    }
    return true;
  });
}

export function SettingsNav({
  activeSection,
  onNavigate,
  onClose,
  codeGraphEnabled = true,
  claudeSettingsAvailable = true,
  remoteAccessEnabled = false,
  width = SIDEBAR_DEFAULT_WIDTH,
  onResize,
  renderHostedRail,
  localSelected = true,
}: SettingsNavProps): JSX.Element {
  const accountProxyAvailable = useAccountProxyPageAvailable();
  const voiceEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyVoiceFeatures.key),
  );
  const hostedLayout = renderHostedRail !== undefined;
  // Its only platform gate is dictation, which runs on this computer.
  const navItems = getVisibleNavItems(
    localPlatform(),
    claudeSettingsAvailable,
    codeGraphEnabled,
    accountProxyAvailable,
    remoteAccessEnabled,
    { hostedLayout, voiceEnabled },
  );
  const visibleNavItems = new Map(
    navItems.map((item) => [item.key, item] as const),
  );
  const selectedTab = settingsRailTab(activeSection);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const searching = query.trim() !== '';
  // While Settings is open, ⌘K searches Settings rather than opening the
  // command palette: the field shows the key, and Settings covers the app.
  // Only while it is open: the rail stays mounted under a closed Settings,
  // and there the key belongs to the command palette.
  const settingsOpen = useNavigationStore((state) => state.settingsOpen);
  // A search belongs to one visit: the rail outlives a closed Settings, and
  // the next open (a deep link to a section too) starts on the rail, not on
  // the last visit's results. Reset while rendering, not in an effect, so
  // no frame shows the old query.
  const [searchedWhileOpen, setSearchedWhileOpen] = useState(settingsOpen);
  if (searchedWhileOpen !== settingsOpen) {
    setSearchedWhileOpen(settingsOpen);
    if (!settingsOpen) setQuery('');
  }
  useEffect(() => {
    if (!settingsOpen) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!isSettingsSearchShortcut(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return (): void =>
      window.removeEventListener('keydown', handleKeyDown, true);
  }, [settingsOpen]);

  const resolveTabs = (
    hostedRow: HostedRailRowRenderer | null,
  ): readonly (readonly RailTab[])[] =>
    RAIL_GROUPS.map((group) =>
      group.entries.flatMap((entry): RailTab[] => {
        if (entry.kind === 'hosted') {
          const hosted =
            hostedRow === null
              ? null
              : hostedRow(entry.page, entry.label, entry.icon);
          if (hosted !== null && hosted !== undefined) {
            const Icon = entry.icon;
            return [
              {
                id: entry.id,
                label: entry.label,
                keywords: entry.keywords,
                icon: <Icon size={16} />,
                row: <Fragment key={`hosted-${entry.page}`}>{hosted}</Fragment>,
                hosted: true,
                open: (scrollTo) =>
                  useNavigationStore
                    .getState()
                    .openAccountOrganizationSettings(
                      { scope: 'account', page: entry.page },
                      { scrollTo },
                    ),
              },
            ];
          }
          if (entry.fallback === undefined) return [];
        }
        const section = entry.kind === 'local' ? entry.section : entry.fallback;
        const item =
          section === undefined ? undefined : visibleNavItems.get(section);
        if (item === undefined) return [];
        const label = entry.label ?? item.label;
        return [
          {
            id: entry.id,
            label,
            icon: item.icon,
            row: (
              <SidebarNavRow
                key={item.key}
                onClick={() => onNavigate(item.key)}
                data-testid={`settings-nav-${item.key}`}
                className="text-left"
                selected={localSelected && selectedTab === item.key}
                icon={item.icon}
              >
                {label}
              </SidebarNavRow>
            ),
            open: (scrollTo) =>
              scrollTo === undefined
                ? onNavigate(item.key)
                : useNavigationStore
                    .getState()
                    .openSettings(item.key, { scrollTo }),
          },
        ];
      }),
    );

  const renderRail = (
    hostedRow: HostedRailRowRenderer | null,
    hostedSearchTabs: readonly HostedSearchTab[] = [],
    organization: ReactNode = null,
  ): ReactNode => {
    const tabsByGroup = resolveTabs(hostedRow);
    if (searching) {
      const hostedTabs = hostedSearchTabs.map(
        (tab): RailTab => ({
          ...tab,
          row: null,
          open: (scrollTo) => tab.open(scrollTo),
        }),
      );
      return (
        <SettingsSearchRail
          tabs={[...tabsByGroup.flat(), ...hostedTabs]}
          query={query}
        />
      );
    }
    const [you, ...local] = RAIL_GROUPS.map((group, index) => {
      const tabs = tabsByGroup[index] ?? [];
      if (tabs.length === 0) return null;
      return (
        <SidebarPageNavGroup
          key={group.id}
          label={group.label}
          testId={`settings-nav-group-${group.id}`}
        >
          {tabs.map((tab) => tab.row)}
        </SidebarPageNavGroup>
      );
    });
    // You and the organization first; this computer's groups below a
    // labelled rule, so they read as one block without a second heading level.
    // Signed out, nothing above is hosted, so the rule would divide nothing.
    const accountShown =
      organization !== null ||
      (tabsByGroup[0] ?? []).some((tab) => tab.hosted === true);
    return (
      <>
        {you}
        {organization}
        {accountShown ? (
          <div
            className="flex items-center gap-2 px-2 pt-4"
            data-testid="settings-nav-this-computer"
          >
            <span className="shrink-0 text-xs fg-tertiary">
              Stored on this computer
            </span>
            <Divider className="flex-1" aria-hidden />
          </div>
        ) : null}
        {local}
      </>
    );
  };
  const groups =
    renderHostedRail === undefined
      ? renderRail(null)
      : renderHostedRail(
          (hostedRow, hostedSearchTabs, organization) =>
            renderRail(hostedRow, hostedSearchTabs, organization),
          { query },
        );
  return (
    <SidebarPageNav
      ariaLabel="Settings"
      sidebarTestId="settings-sidebar"
      backTestId="settings-nav-back"
      resizeHandleTestId="settings-sidebar-resize-handle"
      scrollViewportTestId="settings-nav-scroll-container"
      onBack={onClose}
      width={width}
      onResize={onResize}
      pinned={
        <SearchField
          ref={searchRef}
          aria-label="Search settings"
          placeholder="Search settings"
          // The rail's own field: a row's height and text.
          size="rail"
          value={query}
          onValueChange={setQuery}
          shortcut={SETTINGS_SEARCH_SHORTCUT}
          data-testid="settings-search"
        />
      }
    >
      <nav className="flex flex-col">{groups}</nav>
    </SidebarPageNav>
  );
}
