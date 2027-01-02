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
  readonly description: string;
  readonly href: string;
  readonly icon: typeof User;
}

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

export function accountNavItem(key: AccountNavKey): AccountNavItem {
  const item = ACCOUNT_NAV_ITEMS.find((candidate) => candidate.key === key);
  if (!item) throw new Error(`Unknown account nav item: ${key}`);
  return item;
}

export function visibleAccountNavItems(
  flags: AccountSettingsNavFlags,
): readonly AccountNavItem[] {
  return ACCOUNT_NAV_ITEMS.filter((item) => {
    if (item.key === 'billing') return flags.billingEnabled;
    if (item.key === 'ai-gateway') return flags.aiGatewayEnabled === true;
    if (item.key === 'cloud-chats')
      return flags.providerApiKeys === true || flags.delegationEnabled === true;
    if (item.key === 'model-providers' || item.key === 'delegation')
      return false;
    if (item.key === 'digests') return false;
    if (item.key === 'integrations') return flags.integrationsEnabled;
    if (item.key === 'git') return flags.gitEnabled === true;
    if (item.key === 'externalAgents')
      return flags.externalAgentsEnabled === true;
    if (item.key === 'plugins' || item.key === 'mcp') return false;
    if (item.key === 'labs') return flags.labsEnabled === true;
    if (item.key === 'appearance') return flags.appearanceEnabled === true;
    return true;
  });
}

export function matchAccountNavKey(
  pathname: string | null | undefined,
): AccountNavKey | null {
  if (/^\/account\/external-agents(?:[/?#]|$)/.test(pathname ?? ''))
    return 'externalAgents';
  const page = accountSettingsNavKeyForRoute(parseSettingsPathname(pathname));
  if (page === 'security') return 'account';
  if (page === 'model-providers' || page === 'delegation') return 'cloud-chats';
  return page;
}
