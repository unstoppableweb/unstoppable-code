import { settingBuilders } from './setting-kit';
import type { SettingDefinition, SettingGroup } from './env-schema';

const { setting } = settingBuilders<SettingGroup>();

function harness(description: string): SettingDefinition {
  return setting('e2e', description, { kind: 'e2e' });
}

export const HARNESS_ENV_SETTINGS = {
  CANOPY_PORTAL_E2E: harness('Marks the hermetic portal E2E harness.'),
  CANOPY_PORTAL_E2E_BROWSER_GUESTS: harness(
    'Harness opt-in for browser guests.',
  ),
  CANOPY_PORTAL_E2E_CLOUD_AGENTS: harness('Harness opt-in for cloud agents.'),
  CANOPY_PORTAL_E2E_CLOUD_AGENT_ACTIONS: harness(
    'Harness opt-in for cloud agent actions.',
  ),
  CANOPY_PORTAL_E2E_CLOUD_AGENT_TASKS: harness(
    'Harness opt-in for cloud agent tasks.',
  ),
  CANOPY_PORTAL_E2E_CLOUD_CHAT_SHARING: harness(
    'Harness opt-in for cloud chat sharing.',
  ),
  CANOPY_PORTAL_E2E_CLOUD_PLUGIN_MARKETPLACES: harness(
    'Harness opt-in for plugin marketplaces.',
  ),
  CANOPY_PORTAL_E2E_CLOUD_WORKTREE_ARCHIVE_SAFETY: harness(
    'Harness opt-in for worktree archive safety.',
  ),
  CANOPY_PORTAL_E2E_DIGESTS: harness('Harness opt-in for digests.'),
  CANOPY_PORTAL_E2E_GITHUB_API_BASE_URL: harness('Harness GitHub API stub.'),
  CANOPY_PORTAL_E2E_LEDGER: harness('Harness opt-in for the Agent Ledger.'),
  CANOPY_PORTAL_E2E_MCP_ALLOW_LOCAL_UPSTREAM: harness(
    'Harness allows local MCP upstreams.',
  ),
  CANOPY_PORTAL_E2E_MODEL_ROUTING_GATEWAY_API_KEY: harness(
    'Harness model routing gateway key.',
  ),
  CANOPY_PORTAL_E2E_MODEL_ROUTING_GATEWAY_BASE_URL: harness(
    'Harness model routing gateway URL.',
  ),
  CANOPY_PORTAL_E2E_MODEL_ROUTING_SCENARIOS: harness(
    'Harness model routing scenarios.',
  ),
  CANOPY_PORTAL_E2E_SIGNED_OUT_COMPOSER: harness(
    'Harness opt-in for the signed-out composer.',
  ),
} satisfies Record<string, SettingDefinition>;
