import type { CodexRuntimeAdmin } from './runtime-service';
import type { CodexSpawnProfileRequest } from './profile';
import type { ThreadStartParams } from './generated/v2/ThreadStartParams';
import { applyCodexMultiAgentConfig } from '../../lib/codex-multi-agent';

/*
 * The report-only Codex thread posture (CAN-9909): no tools, no MCP server,
 * no network and no filesystem beyond Codex's minimal runtime paths. Both
 * hosts that run Codex helpers apply it: Electron main and the core daemon's
 * agent host, each through its own Codex runtime.
 */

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
        // Codex needs its platform-minimal runtime paths to launch sandboxed
        // processes. Every other path is denied by the restricted profile's
        // default-deny semantics.
        filesystem: { ':minimal': 'read' },
        network: { enabled: false },
      },
    },
    // Native ChatGPT workspace routing rebuilds the configuration without
    // the typed `permissions` selection. A config that defines a profile but
    // names no default fails that rebuild on every request (Codex 0.169,
    // CAN-7253); this keeps the rebuild on the report-only profile.
    default_permissions: CODEX_REPORT_ONLY_PERMISSION_PROFILE,
    // Empty MCP replacement tables do not suppress named servers inherited
    // from canonical Codex config, so explicitly disable every effective
    // ambient server discovered through config/read.
    mcp_servers: Object.fromEntries(
      ambientMcpServerNames.map((name) => [name, { enabled: false }]),
    ),
    // Remove provider-native tool surfaces which do not live in mcp_servers.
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

/** The thread params a report-only Codex helper starts with. */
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
