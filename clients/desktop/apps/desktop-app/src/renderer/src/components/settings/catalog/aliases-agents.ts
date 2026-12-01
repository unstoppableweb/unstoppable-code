import type { SettingsSectionAliases } from './types';

/**
 * Sections whose rows now live on the providers, models, permissions,
 * personalization tabs (or, for plugins and MCP, on Advanced): a request for
 * one opens that tab, scrolled to the row that replaced it.
 */
export const AGENTS_SECTION_ALIASES: SettingsSectionAliases = {
  // Each provider's own page became its card on Providers.
  claude: { tab: 'account', scrollTo: 'settings-provider-claude' },
  codex: { tab: 'account', scrollTo: 'settings-provider-codex' },
  ollama: { tab: 'account', scrollTo: 'settings-provider-ollama' },
  // The proxy shows on Providers once Labs turns it on; before that the tab
  // opens at its top.
  'account-proxy': {
    tab: 'account',
    scrollTo: 'settings-account-proxy-section',
  },
  // The Default harness page is gone (the composer's model picker sets the
  // harness); requests for it, such as "Connect a harness", land on the
  // providers that can be connected.
  harnesses: { tab: 'account', scrollTo: 'settings-providers' },
  // Orchestrator's model is a Models row; its access is on Permissions and
  // its workflow monitor switch on Advanced.
  'app-advisor': { tab: 'chat', scrollTo: 'settings-models-orchestrator' },
  // Memory is a section of Personalization.
  memory: { tab: 'instructions', scrollTo: 'local-memory-settings' },
  // Plugins and MCP servers are managed in Customize; their two remaining
  // settings are on Advanced.
  plugins: {
    tab: 'performance',
    scrollTo: 'settings-deferred-plugin-loading',
  },
  mcp: { tab: 'performance', scrollTo: 'settings-mcp-auth-pill' },
};
