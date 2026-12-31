import {
  Bot,
  BranchIcon,
  Cloud,
  CreditCard,
  ExperimentIcon,
  Eye,
  FileText,
  ForkSplitIcon,
  Globe,
  KeyIcon,
  Mail,
  Network,
  McpIcon,
  PluginsIcon,
  User,
} from '@canopy/ui-shared/icons/AppIcons';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import { AI_CREDITS_LABEL } from '@canopy/ui-shared';
import {
  ACCOUNT_PUBLIC_PROFILE_PATH,
  accountSettingsNavKeyForRoute,
  type AccountSettingsNavFlags,
} from '@canopy/protocol/settings';
import {
  EXTERNAL_AGENTS_LABEL,
  EXTERNAL_AGENTS_PATH,
} from '../../external-agents/paths';
import { parseSettingsPathname } from './settings-path';

export type AccountNavKey =
  | 'account'
  | 'profile'
  | 'digests'
  | 'notifications'
  | 'integrations'
  | 'git'
  | 'externalAgents'
  | 'plugins'
  | 'mcp'
  | 'delegation'
  | 'model-providers'
  | 'cloud-chats'
  | 'ai-gateway'
  | 'billing'
  | 'labs'
  | 'appearance';

export interface AccountNavItem {
  readonly key: AccountNavKey;
  readonly label: string;
  /** One sentence under the page header title. See `docs/ux-writing.md`. */
  readonly description: string;
  readonly href: string;
  readonly icon: typeof User;
}

/**
 * Order follows the convention the org Settings subtabs adopted: identity
 * first, then how that identity is published, then the controls that protect
 * it, then the commercial surface last. Billing is the target of every
 * external deep link into this surface (/subscribe, the desktop portal
 * hand-off), so its tail position costs it no discoverability.
 *
 * Notifications sits after Public profile on the same reasoning: it is about
 * what Canopy sends outward on the user's behalf, so it follows identity and
 * publication and precedes the protective and commercial controls.
 *
 * Digests is not listed: a digest archive is work to read, not a setting, so
 * the app's scope switcher opens it in the main window with Personal's other
 * pages (`isReadingSettingsRoute`). Notifications keeps the cadence and
 * opt-in settings. The item stays to name the page's header.
 *
 * Connections (the messaging apps and webhooks) follows Notifications: it is
 * how people reach their computer from elsewhere, which reads as a
 * continuation of what leaves the account outward. Git (GitHub for cloud
 * work) follows it: the account agents push and review with. Desktop lists
 * Git under Tools, beside this computer's Git settings.
 *
 * Security has no item of its own: how you sign in is the Account page's
 * Sign-in section, and `/account/security` opens that page there.
 *
 * AI gateway sits directly above Billing: it is the other source of the
 * models agents run on, beside the AI credits Billing sells.
 * Plugins and MCP servers are not listed: Customize manages them, and their
 * routes open it (CAN-8438). Cloud chats follows External agents: it holds
 * what applies only to cloud chats, your own API keys (formerly Model
 * providers) and how far their agents may hand work on (formerly
 * Delegation). Those two items stay only to name their old routes, which
 * open Cloud chats at their section.
 *
 * Labs comes last: it holds features still being tried, not settings of
 * the account itself.
 *
 * The settings rail lists these items; the account page header shows the
 * current item's label and description.
 */
export const ACCOUNT_NAV_ITEMS: readonly AccountNavItem[] = [
  {
    key: 'account',
    label: 'Account',
    description: 'Your name, photo and how you log in.',
    href: '/account',
    icon: User,
  },
  {
    key: 'profile',
    label: 'Public profile',
    description: 'What visitors see when they open your profile.',
    href: ACCOUNT_PUBLIC_PROFILE_PATH,
    icon: Globe,
  },
  {
    key: 'digests',
    label: 'Digests',
    description: 'Summaries of the work you shipped.',
    href: '/account/digests',
    icon: FileText,
  },
  {
    key: 'notifications',
    label: 'Notifications',
    description: 'Choose which emails and push alerts you get.',
    href: '/account/notifications',
    icon: Mail,
  },
  {
    key: 'integrations',
    // "Connections" since the Settings redesign (2026-11-23); the route,
    // the page key and the GitHub return page keep "integrations".
    label: 'Connections',
    description: 'Message your computer from other apps, and add webhooks.',
    href: '/account/integrations',
    icon: PluginsIcon,
  },
  {
    key: 'git',
    label: 'Git',
    description: 'Your GitHub account and how agents work with Git.',
    href: '/account/git',
    icon: BranchIcon,
  },
  {
    key: 'externalAgents',
    label: EXTERNAL_AGENTS_LABEL,
    description:
      'Agents outside this app that you have allowed to act for you. Change what each one can do, pause it, or remove it.',
    href: EXTERNAL_AGENTS_PATH,
    icon: Bot,
  },
  {
    key: 'plugins',
    label: 'Plugins',
    description: `What is used in new chats. Manage it in ${CUSTOMIZE_LABEL}.`,
    href: '/account/plugins',
    icon: PluginsIcon,
  },
  {
    key: 'mcp',
    label: 'MCP servers',
    description: `The MCP servers installed for your agents. Manage them in ${CUSTOMIZE_LABEL}.`,
    href: '/account/mcp',
    icon: McpIcon,
  },
  {
    key: 'delegation',
    label: 'Helper agents',
    description:
      'How many helper agents your cloud chats can use at once, and how many layers deep.',
    href: '/account/delegation',
    icon: ForkSplitIcon,
  },
  {
    key: 'cloud-chats',
    label: 'Cloud chats',
    description:
      'Your own API keys and helper agent limits for chats that run in the cloud.',
    href: '/account/cloud-chats',
    icon: Cloud,
  },
  {
    key: 'model-providers',
    label: 'Model providers',
    description: 'Use your own Claude and ChatGPT API keys in cloud chats.',
    href: '/account/model-providers',
    icon: KeyIcon,
  },
  {
    key: 'ai-gateway',
    label: 'AI gateway',
    description: 'Use models from your own gateway.',
    href: '/account/ai-gateway',
    icon: Network,
  },
  {
    key: 'billing',
    // Keeps its `billing` key and `/account/billing` route, so desktop, email
    // and credit deep links keep working. Named as every organization names
    // its pool: the combined rail lists it under Personal.
    label: AI_CREDITS_LABEL,
    description: 'Your AI Credits, payment methods and billing history.',
    href: '/account/billing',
    icon: CreditCard,
  },
  {
    key: 'appearance',
    label: 'Appearance',
    description: 'How chats look while agents work.',
    href: '/account/appearance',
    icon: Eye,
  },
  {
    key: 'labs',
    label: 'Labs',
    description: 'Try features we are still working on.',
    href: '/account/labs',
    icon: ExperimentIcon,
  },
];

/** The item for a key; the page header reads its label and description. */
export function accountNavItem(key: AccountNavKey): AccountNavItem {
  const item = ACCOUNT_NAV_ITEMS.find((candidate) => candidate.key === key);
  if (!item) throw new Error(`Unknown account nav item: ${key}`);
  return item;
}

/**
 * The flag-gated items each follow the flag their own page guards on, resolved
 * server-side, so an item never leads to a feature-off 404 or a redirect.
 */
export function visibleAccountNavItems(
  flags: AccountSettingsNavFlags,
): readonly AccountNavItem[] {
  return ACCOUNT_NAV_ITEMS.filter((item) => {
    if (item.key === 'billing') return flags.billingEnabled;
    if (item.key === 'ai-gateway') return flags.aiGatewayEnabled === true;
    // Shown while either of its sections is: the `providerApiKeys`
    // capability (API keys) or cloud managed delegation, as the page is.
    if (item.key === 'cloud-chats')
      return flags.providerApiKeys === true || flags.delegationEnabled === true;
    // Sections of Cloud chats now; the items only name their old routes.
    if (item.key === 'model-providers' || item.key === 'delegation')
      return false;
    // Read in the main window, not in Settings (`isReadingSettingsRoute`).
    if (item.key === 'digests') return false;
    if (item.key === 'integrations') return flags.integrationsEnabled;
    if (item.key === 'git') return flags.gitEnabled === true;
    if (item.key === 'externalAgents')
      return flags.externalAgentsEnabled === true;
    // Managed in Customize (CAN-8438): their routes open it, and the items
    // stay only to name an old route's header.
    if (item.key === 'plugins' || item.key === 'mcp') return false;
    if (item.key === 'labs') return flags.labsEnabled === true;
    if (item.key === 'appearance') return flags.appearanceEnabled === true;
    return true;
  });
}

/**
 * The account item a route belongs to, including deep sub-routes. `null` for
 * routes outside `/account` and for unknown account sub-routes, so a caller
 * never marks an unrelated item current.
 */
export function matchAccountNavKey(
  pathname: string | null | undefined,
): AccountNavKey | null {
  // External agents is a hosted web page, not a shared settings route.
  if (/^\/account\/external-agents(?:[/?#]|$)/.test(pathname ?? ''))
    return 'externalAgents';
  const page = accountSettingsNavKeyForRoute(parseSettingsPathname(pathname));
  // Security is the Account page opened at its Sign-in section, and Model
  // providers and Delegation are sections of Cloud chats.
  if (page === 'security') return 'account';
  if (page === 'model-providers' || page === 'delegation') return 'cloud-chats';
  return page;
}
