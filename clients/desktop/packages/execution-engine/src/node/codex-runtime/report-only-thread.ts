import type { CodexRuntimeAdmin } from './runtime-service';
import type { CodexSpawnProfileRequest } from './profile';
import type { ThreadStartParams } from './generated/v2/ThreadStartParams';
import { applyCodexMultiAgentConfig } from '../../lib/codex-multi-agent';

const CODEX_REPORT_ONLY_PERMISSION_PROFILE = 'canopy_report_only';

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return isRecordValue(value) ? value : null;
}

function configuredMcpServerNames(configReadResponse: unknown): string[] {
  const response = recordValue(configReadResponse);
  const config = recordValue(response?.config);
  const mcpServers = recordValue(config?.mcp_servers);
  return mcpServers ? Object.keys(mcpServers) : [];
}

function codexReportOnlyPermissionConfig(
  ambientMcpServerNames: readonly string[],
): NonNullable<ThreadStartParams['config']> {
  return {
    permissions: {
      [CODEX_REPORT_ONLY_PERMISSION_PROFILE]: {
        filesystem: { ':minimal': 'read' },
        network: { enabled: false },
      },
    },
    default_permissions: CODEX_REPORT_ONLY_PERMISSION_PROFILE,
    mcp_servers: Object.fromEntries(
      ambientMcpServerNames.map((name) => [name, { enabled: false }]),
    ),
    'features.apps': false,
    'features.browser_use': false,
    'features.browser_use_external': false,
    'features.code_mode_host': false,
    'features.computer_use': false,
    'features.hooks': false,
    'features.image_generation': false,
    'features.in_app_browser': false,
    'agents.enabled': false,
    'features.multi_agent': false,
    'features.multi_agent_v2': false,
    'features.plugins': false,
    'features.shell_tool': false,
    'features.skill_search': false,
    'features.unified_exec': false,
    'features.workspace_dependencies': false,
    web_search: 'disabled',
  };
}

export async function prepareCodexReportOnlyThreadParams(
  admin: CodexRuntimeAdmin,
  cwd: string,
  config: NonNullable<ThreadStartParams['config']>,
  profile: CodexSpawnProfileRequest,
): Promise<
  Pick<
    ThreadStartParams,
    'permissions' | 'dynamicTools' | 'environments' | 'config'
  >
> {
  const response = await admin.request('config/read', { cwd }, profile);
  const serverNames = Array.from(
    new Set([
      ...configuredMcpServerNames(response),
      ...Object.keys(recordValue(config.mcp_servers) ?? {}),
    ]),
  );
  return {
    permissions: CODEX_REPORT_ONLY_PERMISSION_PROFILE,
    dynamicTools: [],
    environments: [],
    config: {
      ...applyCodexMultiAgentConfig(config, { enabled: false }),
      ...codexReportOnlyPermissionConfig(serverNames),
    },
  };
}
