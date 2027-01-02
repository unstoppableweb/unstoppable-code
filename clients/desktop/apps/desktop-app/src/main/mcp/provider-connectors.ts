import { listCuratedMcpServers } from './curated-catalog';
import {
  getBundledClaudeBinaryPath,
  getEnhancedEnv,
} from '@canopy/execution-engine/pipelines/config-paths';
import { normalizeCapabilityName } from '@canopy/desktop-shared/lib/normalize-capability-name';
import type { ClaudeCodeMcpServer } from '@canopy/protocol/mcp-servers';
import type {
  ProviderAlternateRoute,
  ProviderConnectorEntry,
  ProviderConnectorListResult,
} from '@canopy/execution-engine/types/mcp-servers';
import { stripVTControlCharacters } from 'node:util';
import { runClaudeCliProcessOffMain } from '../agents/claude-process-host-runner';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE,
  type ProviderConnectorCatalogEntry,
} from '@canopy/protocol/canopy-core';
import { listProviderConnectorsThroughCore } from '../canopy-runtime/mcp-removal-dispatch';

export async function listAdvertisedProviderConnectors(): Promise<
  ProviderConnectorListResult[]
> {
  const catalog = await listCuratedMcpServers();
  const catalogEntries = catalog.servers.map(
    (entry): ProviderConnectorCatalogEntry => ({
      name: entry.name,
      ...(entry.providerConnector
        ? {
            providerConnector: {
              providers: [...entry.providerConnector.providers],
              ...(entry.providerConnector.codexConnectorId
                ? {
                    codexConnectorId: entry.providerConnector.codexConnectorId,
                  }
                : {}),
            },
          }
        : {}),
    }),
  );
  let claudeAdvertised: boolean;
  let codex: ProviderConnectorListResult;
  try {
    ({ claudeAdvertised, codex } =
      await listProviderConnectorsThroughCore(catalogEntries));
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE
    ) {
      claudeAdvertised = catalogEntries.some((entry) =>
        entry.providerConnector?.providers.includes('claude'),
      );
      codex = {
        provider: 'codex',
        connectors: [],
        unavailableReason: 'no-directory-cache',
        detail: error.payload.message,
      };
    } else {
      throw error;
    }
  }
  const claude = await listClaudeProviderConnectors();
  return [
    claudeAdvertised
      ? claude
      : {
          provider: 'claude',
          connectors: [],
          claudeCodeServers: claude.claudeCodeServers,
        },
    codex,
  ];
}

const CLAUDE_CONNECTOR_PREFIX = 'claude.ai ';
const CLAUDE_PLUGIN_SERVER_PREFIX = 'plugin:';

const LIST_TIMEOUT_MS = 60_000;
const LIST_MAX_OUTPUT_BYTES = 512 * 1024;

const CLAUDE_API_KEY_ENV_VARS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
];

const LIST_LINE = /^(.+?):\s+(.*?)\s+-\s+(.*)$/;
const CLAUDE_CONNECTORS_DISABLED_WARNING =
  /^[\t ]*(?:(?:warning:|⚠\uFE0F?)[\t ]*)?claude\.ai connectors are disabled\b/im;

function hasClaudeConnectorsDisabledWarning(output: string): boolean {
  return CLAUDE_CONNECTORS_DISABLED_WARNING.test(
    stripVTControlCharacters(output),
  );
}

function claudeConnectorsDisabled(): ProviderConnectorListResult {
  return {
    provider: 'claude',
    connectors: [],
    unavailableReason: 'api-key-precedence',
    detail: 'Claude Code turned off claude.ai connectors for this check.',
  };
}

function firstNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export async function listClaudeProviderConnectors(): Promise<ProviderConnectorListResult> {
  const env = getEnhancedEnv();
  const apiKeyVar = CLAUDE_API_KEY_ENV_VARS.find((name) =>
    firstNonEmpty(env[name]),
  );
  const apiKeyPrecedence: ProviderConnectorListResult | undefined = apiKeyVar
    ? {
        provider: 'claude',
        connectors: [],
        unavailableReason: 'api-key-precedence',
        detail: `${apiKeyVar} takes precedence over your claude.ai login, so account connectors are disabled.`,
      }
    : undefined;

  let stdout: string;
  let stderr: string;
  try {
    ({ stdout, stderr } = await runClaudeCliProcessOffMain({
      command: getBundledClaudeBinaryPath(),
      args: ['mcp', 'list'],
      env,
      timeoutMs: LIST_TIMEOUT_MS,
      maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
    }));
  } catch (error: unknown) {
    if (apiKeyPrecedence) return apiKeyPrecedence;
    const detail = error instanceof Error ? error.message : 'Unknown error';
    if (hasClaudeConnectorsDisabledWarning(detail)) {
      return claudeConnectorsDisabled();
    }
    return {
      provider: 'claude',
      connectors: [],
      unavailableReason: 'cli-failed',
      detail,
    };
  }

  const alternateRoutes = parseClaudeAlternateRoutes(stdout);
  const claudeCodeServers = parseClaudeCodeServers(stdout);
  if (apiKeyPrecedence)
    return { ...apiKeyPrecedence, alternateRoutes, claudeCodeServers };
  if (
    hasClaudeConnectorsDisabledWarning(stdout) ||
    hasClaudeConnectorsDisabledWarning(stderr)
  ) {
    return {
      ...claudeConnectorsDisabled(),
      alternateRoutes,
      claudeCodeServers,
    };
  }
  return {
    provider: 'claude',
    connectors: parseClaudeConnectorList(stdout),
    alternateRoutes,
    claudeCodeServers,
  };
}

export function parseClaudeAlternateRoutes(
  stdout: string,
): ProviderAlternateRoute[] {
  const routes: ProviderAlternateRoute[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith(CLAUDE_CONNECTOR_PREFIX)) continue;
    const match = LIST_LINE.exec(line);
    if (!match) continue;
    const [, name, , status] = match;
    if (!name || !status || !isConnectedStatus(status)) continue;
    routes.push({
      normalizedName: normalizeCapabilityName(name),
      serverName: name,
    });
  }
  return routes;
}

export function parseClaudeCodeServers(stdout: string): ClaudeCodeMcpServer[] {
  const servers: ClaudeCodeMcpServer[] = [];
  for (const rawLine of stripVTControlCharacters(stdout).split('\n')) {
    const line = rawLine.trim();
    if (
      line.startsWith(CLAUDE_CONNECTOR_PREFIX) ||
      line.startsWith(CLAUDE_PLUGIN_SERVER_PREFIX)
    )
      continue;
    const [, name, target, status] = LIST_LINE.exec(line) ?? [];
    if (!name || !status) continue;
    const address = /^https?:\/\/\S+/i.exec(target ?? '')?.[0];
    const host =
      address !== undefined && URL.canParse(address)
        ? new URL(address).host
        : undefined;
    servers.push({
      name,
      ...(host ? { host } : {}),
      status: /needs authentication/i.test(status)
        ? 'needs_login'
        : isConnectedStatus(status)
          ? 'connected'
          : 'failed',
    });
  }
  return servers;
}

export function parseClaudeConnectorList(
  stdout: string,
): ProviderConnectorEntry[] {
  const connectors: ProviderConnectorEntry[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith(CLAUDE_CONNECTOR_PREFIX)) continue;
    const match = LIST_LINE.exec(line);
    if (!match) continue;
    const [, name, , status] = match;
    if (!name || !status) continue;
    connectors.push({
      name,
      displayName: name.slice(CLAUDE_CONNECTOR_PREFIX.length),
      connected: isConnectedStatus(status),
      status: status.trim(),
    });
  }
  return connectors;
}

function isConnectedStatus(status: string): boolean {
  const trimmed = status.trim();
  return /^[✔✓]/.test(trimmed) || /^connected\b/i.test(trimmed);
}
