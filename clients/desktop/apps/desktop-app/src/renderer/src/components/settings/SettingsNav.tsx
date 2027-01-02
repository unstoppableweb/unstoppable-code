import { ORCHESTRATOR_LABEL, REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  isOllamaSupportedOnPlatform,
  isVoiceDictationPlatform,
} from '@canopy/desktop-shared/platform-capabilities';
import type { SettingsSection as SharedSettingsSection } from '@canopy/desktop-shared/types';
import {
  AppAdvisorIcon,
  Bell2Icon,
  BranchIcon,
  BrightnessAutoIcon,
  Cloud,
  CreditCard,
  ChatIcon,
  ClaudeIcon,
  CommandIcon,
  SpeakerIcon,
  CodeBracketsIcon,
  CodexIcon,
  InfoIcon,
  ExperimentIcon,
  JiraIcon,
  LinearIcon,
  FileIcon,
  Globe,
  GlobeIcon,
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
import { AI_CREDITS_LABEL, SearchField } from '@canopy/ui-shared/components';
import { useNavigationStore } from '@/stores/navigationStore';
import { SETTINGS_SEARCH_ENTRIES, settingsSectionAlias } from './catalog';
import { offeredSearchEntries } from './catalog/search-facts';
import { useSettingsSearchFacts } from './catalog/use-search-facts';
import { isShortcutEvent } from '@canopy/ui-app/find';
import { formatShortcut } from '@/lib/keyboardShortcuts';
import { localPlatform } from '@/lib/local-platform';
import { useJiraEnabled } from '@/hooks/useIssueTrackerOffers';

export type SettingsSection = SharedSettingsSection;

interface SettingsNavProps {
  activeSection: SettingsSection;
  onNavigate: (section: SettingsSection) => void;
  onClose: () => void;
  claudeSettingsAvailable?: boolean;
  remoteAccessEnabled?: boolean;
  width?: number;
  onResize?: (widthPx: number) => void;
  renderHostedRail?: (
    renderPersonalRail: PersonalRailRenderer,
    search: HostedRailSearch,
  ) => ReactNode;
  localSelected?: boolean;
}

export type HostedRailRowRenderer = (
  page: RailHostedPage,
  label: string,
  icon: RailHostedIcon,
) => ReactNode;

export interface HostedRailSearch {
  readonly query: string;
}

export interface HostedSearchTab extends SettingsSearchTab {
  readonly open: (scrollTo?: string) => void;
}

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
    icon: <MacbookIcon size="sm" />,
  },
  {
    key: 'performance',
    label: 'Advanced',
    icon: <ResourceMonitorIcon size="sm" />,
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
    key: 'linear',
    label: 'Linear',
    icon: <LinearIcon size={16} />,
  },
  {
    key: 'jira',
    label: 'Jira',
    icon: <JiraIcon size={16} />,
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
      'linear',
      'jira',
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
    keys: ['performance', 'experiments', 'legal'],
  },
];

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
      'linear',
      'jira',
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
    keys: ['performance', 'experiments', 'legal'],
  },
];

const HOSTED_NAV_GROUPS: readonly NavGroup[] = [
  HOSTED_APP_NAV_GROUP,
  ...HOSTED_TRAILING_NAV_GROUPS,
];

const HOSTED_NAV_OMITTED_SECTIONS: ReadonlySet<SettingsSection> =
  new Set<SettingsSection>(['notifications']);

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

type RailEntry =
  | {
      readonly id: string;
      readonly kind: 'local';
      readonly section: SettingsSection;
      readonly label?: string;
      readonly searchLabel?: string;
    }
  | {
      readonly id: string;
      readonly kind: 'hosted';
      readonly page: RailHostedPage;
      readonly label: string;
      readonly icon: RailHostedIcon;
      readonly fallback?: SettingsSection;
      readonly keywords?: string;
    };

interface RailGroup {
  readonly id: string;
  readonly label: string;
  readonly entries: readonly RailEntry[];
}

const RAIL_GROUPS: readonly RailGroup[] = [
  {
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
        label: 'Profile',
        keywords: 'public profile',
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
        keywords: 'messaging apps slack telegram discord webhooks',
        icon: Link,
      },
      {
        id: 'cloud-chats',
        kind: 'hosted',
        page: 'cloud-chats',
        label: 'Cloud chats',
        keywords:
          'model providers api keys claude chatgpt anthropic openai delegation delegates helper agents',
        icon: Cloud,
      },
      {
        id: 'billing',
        kind: 'hosted',
        page: 'billing',
        label: AI_CREDITS_LABEL,
        keywords: 'billing payment methods invoices',
        icon: CreditCard,
      },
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
      {
        id: 'memory',
        kind: 'local',
        section: 'memory',
        label: 'Memory',
        searchLabel: 'Local memory',
      },
    ],
  },
  {
    id: 'integrations',
    label: 'Tools',
    entries: [
      {
        id: 'git',
        kind: 'hosted',
        page: 'git',
        label: 'Git',
        keywords: 'github account sign in login token branches commits',
        icon: BranchIcon,
        fallback: 'git',
      },
      { id: 'linear', kind: 'local', section: 'linear' },
      { id: 'jira', kind: 'local', section: 'jira' },
      { id: 'terminal', kind: 'local', section: 'terminal' },
      { id: 'files', kind: 'local', section: 'files' },
      { id: 'browser', kind: 'local', section: 'browser' },
    ],
  },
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
      { id: 'remote', kind: 'local', section: 'remote-access' },
    ],
  },
  {
    id: 'system',
    label: 'System',
    entries: [
      { id: 'privacy', kind: 'local', section: 'privacy' },
      {
        id: 'advanced',
        kind: 'local',
        section: 'performance',
        label: 'Advanced',
      },
      { id: 'labs', kind: 'local', section: 'experiments' },
      { id: 'about', kind: 'local', section: 'legal' },
    ],
  },
];

const SETTINGS_SECTION_RAIL_TAB: Partial<
  Record<SettingsSection, SettingsSection>
> = {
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

// eslint-disable-next-line react-refresh/only-export-components
export function settingsRailTab(section: SettingsSection): SettingsSection {
  return (
    settingsSectionAlias(section)?.tab ??
    SETTINGS_SECTION_RAIL_TAB[section] ??
    section
  );
}

interface RailTab extends SettingsSearchTab {
  readonly row: ReactNode;
  readonly open: (scrollTo: string | undefined) => void;
  readonly hosted?: boolean;
}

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

const SETTINGS_SEARCH_SHORTCUT = [formatShortcut('⌘K', 'Ctrl K')] as const;

function isSettingsSearchShortcut(event: KeyboardEvent): boolean {
  return isShortcutEvent(event, 'k');
}

export interface VisibleNavItemsOptions {
  readonly hostedLayout?: boolean;
  readonly voiceEnabled?: boolean;
  readonly jiraEnabled?: boolean;
  readonly botsOn?: boolean;
}

// eslint-disable-next-line react-refresh/only-export-components
export function getVisibleNavItems(
  platform: NodeJS.Platform,
  claudeSettingsAvailable = true,
  remoteAccessEnabled = false,
  options: VisibleNavItemsOptions = {},
): NavItem[] {
  const orderedItems =
    options.hostedLayout === true
      ? getHostedOrderedNavItems()
      : getOrderedNavItems();
  const namedItems =
    options.botsOn === true
      ? orderedItems.map((item) =>
          item.key === 'app-advisor' ? { ...item, label: 'Bots' } : item,
        )
      : orderedItems;
  return namedItems.filter((item) => {
    if (item.key === 'remote-access') return remoteAccessEnabled;
    if (item.key === 'voice') return options.voiceEnabled === true;
    if (item.key === 'jira') return options.jiraEnabled === true;
    if (item.key === 'dictation') {
      return isVoiceDictationPlatform(platform);
    }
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
  claudeSettingsAvailable = true,
  remoteAccessEnabled = false,
  width = SIDEBAR_DEFAULT_WIDTH,
  onResize,
  renderHostedRail,
  localSelected = true,
}: SettingsNavProps): JSX.Element {
  const hostedLayout = renderHostedRail !== undefined;
  const jiraEnabled = useJiraEnabled();
  const navItems = getVisibleNavItems(
    localPlatform(),
    claudeSettingsAvailable,
    remoteAccessEnabled,
    { hostedLayout, voiceEnabled: true, jiraEnabled },
  );
  const visibleNavItems = new Map(
    navItems.map((item) => [item.key, item] as const),
  );
  const selectedTab = settingsRailTab(activeSection);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const searching = query.trim() !== '';
  const settingsOpen = useNavigationStore((state) => state.settingsOpen);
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
            label:
              entry.kind === 'local' ? (entry.searchLabel ?? label) : label,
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
      const hostedTabs = hostedSearchTabs.map((tab): RailTab => ({
        ...tab,
        row: null,
        open: (scrollTo) => tab.open(scrollTo),
      }));
      return (
        <SettingsSearchRail
          tabs={[...tabsByGroup.flat(), ...hostedTabs]}
          query={query}
        />
      );
    }
    return (
      <>
        {organization}
        {RAIL_GROUPS.map((group, index) => {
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
        })}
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
