import type { PanelKind } from '@canopy/protocol/panels';
import type {
  AccountSettingsPage,
  OrganizationSettingsPage,
  SettingsRoute,
} from '@canopy/protocol/settings';
import type {
  NavigationPage,
  SettingsSection,
} from '@canopy/desktop-shared/types';

type RouteLiteral = `app://${string}`;

export const NAVIGATION_PAGE_ROUTES = Object.freeze({
  'mcp-account-connections': 'app://main/mcp-account-connections',
  main: 'app://main',
  home: 'app://main/home',
  chat: 'app://main/chat',
  'cloud-chat': 'app://main/cloud-chat',
  pipelines: 'app://main/pipelines',
  plugins: 'app://main/plugins',
  audit: 'app://main/audit',
  workflows: 'app://main/workflows',
  'workflows-schedule': 'app://main/workflows-schedule',
  'workflows-library': 'app://main/workflows-library',
  automations: 'app://main/automations',
  watchers: 'app://main/watchers',
  statistics: 'app://main/statistics',
  usage: 'app://main/usage',
  environments: 'app://main/environments',
  workers: 'app://main/workers',
  'shared-artifacts': 'app://main/shared-artifacts',
  bots: 'app://main/bots',
  decisions: 'app://main/decisions',
  feed: 'app://main/feed',
  'hosted-page': 'app://main/hosted-page',
  'header-states': 'app://main/header-states',
  'worktree-states': 'app://main/worktree-states',
  'activity-states': 'app://main/activity-states',
  'message-bubble-states': 'app://main/message-bubble-states',
  'change-review': 'app://main/change-review',
  'notice-states': 'app://main/notice-states',
} as const satisfies Record<NavigationPage, RouteLiteral>);

export const SETTINGS_SECTION_ROUTES = Object.freeze({
  memory: 'app://settings/memory',
  canopy: 'app://settings/canopy',
  performance: 'app://settings/performance',
  shortcuts: 'app://settings/shortcuts',
  display: 'app://settings/display',
  notifications: 'app://settings/notifications',
  account: 'app://settings/account',
  privacy: 'app://settings/privacy',
  'remote-access': 'app://settings/remote-access',
  chat: 'app://settings/chat',
  'code-graph': 'app://settings/code-graph',
  instructions: 'app://settings/instructions',
  harnesses: 'app://settings/harnesses',
  plugins: 'app://settings/plugins',
  'app-advisor': 'app://settings/app-advisor',
  terminal: 'app://settings/terminal',
  browser: 'app://settings/browser',
  files: 'app://settings/files',
  'plan-detection': 'app://settings/plan-detection',
  dictation: 'app://settings/dictation',
  voice: 'app://settings/voice',
  codex: 'app://settings/codex',
  claude: 'app://settings/claude',
  ollama: 'app://settings/ollama',
  'account-proxy': 'app://settings/account-proxy',
  git: 'app://settings/git',
  linear: 'app://settings/linear',
  jira: 'app://settings/jira',
  applications: 'app://settings/applications',
  mcp: 'app://settings/mcp',
  approvals: 'app://settings/approvals',
  experiments: 'app://settings/experiments',
  environment: 'app://settings/environment',
  feedback: 'app://settings/feedback',
  legal: 'app://settings/legal',
} as const satisfies Record<SettingsSection, RouteLiteral>);

export type HostedSettingsPageKey =
  | `account/${AccountSettingsPage}`
  | 'organizations/list'
  | `organization/${OrganizationSettingsPage}`;

export const HOSTED_SETTINGS_PAGE_ROUTES = Object.freeze({
  'account/account': 'app://settings/account/account',
  'account/profile': 'app://settings/account/profile',
  'account/digests': 'app://settings/account/digests',
  'account/notifications': 'app://settings/account/notifications',
  'account/integrations': 'app://settings/account/integrations',
  'account/git': 'app://settings/account/git',
  'account/plugins': 'app://settings/account/plugins',
  'account/mcp': 'app://settings/account/mcp',
  'account/delegation': 'app://settings/account/delegation',
  'account/security': 'app://settings/account/security',
  'account/model-providers': 'app://settings/account/model-providers',
  'account/cloud-chats': 'app://settings/account/cloud-chats',
  'account/ai-gateway': 'app://settings/account/ai-gateway',
  'account/billing': 'app://settings/account/billing',
  'account/labs': 'app://settings/account/labs',
  'account/appearance': 'app://settings/account/appearance',
  'organizations/list': 'app://settings/organizations/list',
  'organization/feed': 'app://settings/organization/feed',
  'organization/statistics': 'app://settings/organization/statistics',
  'organization/digests': 'app://settings/organization/digests',
  'organization/members': 'app://settings/organization/members',
  'organization/groups': 'app://settings/organization/groups',
  'organization/projects': 'app://settings/organization/projects',
  'organization/memory': 'app://settings/organization/memory',
  'organization/transcripts': 'app://settings/organization/transcripts',
  'organization/settings': 'app://settings/organization/settings',
} as const satisfies Record<HostedSettingsPageKey, RouteLiteral>);

export function hostedSettingsPageKey(
  route: SettingsRoute,
): HostedSettingsPageKey {
  switch (route.scope) {
    case 'account':
      return `account/${route.page}`;
    case 'organizations':
      return 'organizations/list';
    case 'organization':
      return `organization/${route.page}`;
  }
}

export const PANEL_KIND_ROUTES = Object.freeze({
  chat: null,
  'file-diff': 'app://panel/file-diff',
  terminal: 'app://panel/terminal',
  'activity-section': 'app://panel/activity-section',
  browser: 'app://panel/browser',
  'file-explorer': 'app://panel/file-explorer',
  'change-diagram': 'app://panel/change-diagram',
  'activity-card': 'app://panel/activity-card',
  usage: 'app://panel/usage',
  automations: 'app://panel/automations',
  'pipeline-execution': 'app://panel/pipeline-execution',
  plan: 'app://panel/plan',
  'plan-diagram': 'app://panel/plan-diagram',
  'chat-visuals': 'app://panel/chat-visuals',
  subagents: 'app://panel/subagents',
  'subagent-chat': 'app://panel/subagent-chat',
  ledger: 'app://panel/ledger',
  cost: 'app://panel/cost',
  'session-breakdown': 'app://panel/session-breakdown',
  'new-tab': 'app://panel/new-tab',
  'mod-pane': 'app://panel/mod-pane',
  'bot-work': 'app://panel/bot-work',
} as const satisfies Record<PanelKind, RouteLiteral | null>);

const STANDALONE_ROUTES = [
  'app://main',
  'app://main/worktree-chat',
  'app://settings',
  'app://app-advisor',
] as const satisfies readonly RouteLiteral[];

export type PostHogRoute =
  | (typeof NAVIGATION_PAGE_ROUTES)[NavigationPage]
  | NonNullable<(typeof SETTINGS_SECTION_ROUTES)[SettingsSection]>
  | (typeof HOSTED_SETTINGS_PAGE_ROUTES)[HostedSettingsPageKey]
  | NonNullable<(typeof PANEL_KIND_ROUTES)[PanelKind]>
  | (typeof STANDALONE_ROUTES)[number];

export const POSTHOG_MAIN_ROUTE: PostHogRoute = 'app://main';

export const POSTHOG_SETTINGS_ROUTE: PostHogRoute = 'app://settings';

export const POSTHOG_APP_ADVISOR_ROUTE: PostHogRoute = 'app://app-advisor';

export const POSTHOG_WORKTREE_CHAT_ROUTE: PostHogRoute =
  'app://main/worktree-chat';

export const POSTHOG_ROUTE_VALUES: readonly PostHogRoute[] = Array.from(
  new Set<PostHogRoute>(
    [
      ...Object.values(NAVIGATION_PAGE_ROUTES),
      ...Object.values(SETTINGS_SECTION_ROUTES),
      ...Object.values(HOSTED_SETTINGS_PAGE_ROUTES),
      ...Object.values(PANEL_KIND_ROUTES),
      ...STANDALONE_ROUTES,
    ].filter((route): route is PostHogRoute => route !== null),
  ),
).sort();

export const POSTHOG_ROUTES: ReadonlySet<PostHogRoute> = new Set<PostHogRoute>(
  POSTHOG_ROUTE_VALUES,
);

export function isPostHogRoute(value: unknown): value is PostHogRoute {
  return typeof value === 'string' && POSTHOG_ROUTES.has(value as PostHogRoute);
}

export function toPostHogRoute(value: unknown): PostHogRoute | null {
  return isPostHogRoute(value) ? value : null;
}

export function routeForNavigationPage(page: NavigationPage): PostHogRoute {
  return toPostHogRoute(NAVIGATION_PAGE_ROUTES[page]) ?? POSTHOG_MAIN_ROUTE;
}

export function routeForSettingsSection(
  section: SettingsSection,
): PostHogRoute | null {
  return toPostHogRoute(SETTINGS_SECTION_ROUTES[section]);
}

export function routeForHostedSettingsRoute(
  route: SettingsRoute,
): PostHogRoute | null {
  return toPostHogRoute(
    HOSTED_SETTINGS_PAGE_ROUTES[hostedSettingsPageKey(route)],
  );
}

export function routeForPanelKind(kind: PanelKind): PostHogRoute | null {
  return toPostHogRoute(PANEL_KIND_ROUTES[kind]);
}

export const POSTHOG_SCREEN_ROUTE_PROPERTY = 'screen_route';

export const POSTHOG_CURRENT_URL_PROPERTY = '$current_url';

export const POSTHOG_PAGEVIEW_EVENT = '$pageview';
export const POSTHOG_PAGELEAVE_EVENT = '$pageleave';

export interface PostHogRouteProperties {
  [POSTHOG_SCREEN_ROUTE_PROPERTY]: PostHogRoute;
  [POSTHOG_CURRENT_URL_PROPERTY]: PostHogRoute;
}

export function buildPostHogRouteProperties(
  route: PostHogRoute,
): PostHogRouteProperties {
  return {
    [POSTHOG_SCREEN_ROUTE_PROPERTY]: route,
    [POSTHOG_CURRENT_URL_PROPERTY]: route,
  };
}
