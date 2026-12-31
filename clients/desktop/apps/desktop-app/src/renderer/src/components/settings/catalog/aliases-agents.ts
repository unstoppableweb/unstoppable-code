import type { SettingsSectionAliases } from './types';

export const AGENTS_SECTION_ALIASES: SettingsSectionAliases = {
  claude: { tab: 'account', scrollTo: 'settings-provider-claude' },
  codex: { tab: 'account', scrollTo: 'settings-provider-codex' },
  ollama: { tab: 'account', scrollTo: 'settings-provider-ollama' },
  'account-proxy': {
    tab: 'account',
    scrollTo: 'settings-account-proxy-section',
  },
  harnesses: { tab: 'account', scrollTo: 'settings-providers' },
  'app-advisor': { tab: 'chat', scrollTo: 'settings-models-orchestrator' },
  plugins: {
    tab: 'performance',
    scrollTo: 'settings-deferred-plugin-loading',
  },
  mcp: { tab: 'performance', scrollTo: 'settings-mcp-auth-pill' },
};
