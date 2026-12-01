// ---------------------------------------------------------------------------
// Test-only harness switches for the web app (CAN-8179).
//
// Every `CANOPY_PORTAL_E2E*` variable the web app reads, declared apart from
// `env-schema.ts` so no runtime bundle carries the names: the server and the
// workers bundle `env-schema.ts`, and nothing outside tests and the env
// census may import this file. A production build strips every read of these
// switches, and a production server refuses to start while one is set
// (`test-switches.ts`). Each name must start with `CANOPY_PORTAL_E2E`.
// ---------------------------------------------------------------------------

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
  CANOPY_PORTAL_E2E_CLOUD_MCP_ACCOUNT_CONNECTIONS: harness(
    'Harness opt-in for MCP account connections.',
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
  CANOPY_PORTAL_E2E_MCP_REMOTE_CONTROL: harness(
    'Harness opt-in for MCP Remote Control tools.',
  ),
  CANOPY_PORTAL_E2E_MCP_SERVER: harness('Harness opt-in for the MCP server.'),
  CANOPY_PORTAL_E2E_MODEL_ROUTING_GATEWAY_API_KEY: harness(
    'Harness model routing gateway key.',
  ),
  CANOPY_PORTAL_E2E_MODEL_ROUTING_GATEWAY_BASE_URL: harness(
    'Harness model routing gateway URL.',
  ),
  CANOPY_PORTAL_E2E_MODEL_ROUTING_SCENARIOS: harness(
    'Harness model routing scenarios.',
  ),
  CANOPY_PORTAL_E2E_ORG_PROJECTS: harness(
    'Harness opt-in for organization projects.',
  ),
  CANOPY_PORTAL_E2E_SIGNED_OUT_COMPOSER: harness(
    'Harness opt-in for the signed-out composer.',
  ),
} satisfies Record<string, SettingDefinition>;

export type HarnessSettingName = keyof typeof HARNESS_ENV_SETTINGS;
