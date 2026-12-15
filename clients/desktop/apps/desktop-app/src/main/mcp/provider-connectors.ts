import { listCuratedMcpServers } from './curated-catalog';
import {
  getBundledClaudeBinaryPath,
  getEnhancedEnv,
} from '@canopy/execution-engine/pipelines/config-paths';
import { normalizeCapabilityName } from '@canopy/desktop-shared/lib/normalize-capability-name';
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

/**
 * Provider-managed MCP connectors — Google Workspace and friends, authenticated
 * against the *provider's* OAuth client rather than Canopy's.
 *
 * Canopy owns none of this auth. Anthropic hosts the connector, the user links
 * it to their claude.ai account, and Claude Code fetches the list at session
 * start. Canopy's role is to make that discoverable and to explain the cases
 * where the connectors silently will not load.
 *
 * The payoff is that Gmail and Drive need no Canopy-registered OAuth client,
 * which means no Google restricted-scope verification and no annual CASA
 * assessment for those surfaces — that burden stays with the provider.
 */

/** The existing desktop read, also projected by Portal's MCP inventory. */
export async function listAdvertisedProviderConnectors(): Promise<
  ProviderConnectorListResult[]
> {
  // The served catalog is the only source of what is advertised; main keeps
  // fetching and caching it. The core filters it and reads Codex's on-disk
  // directory (CAN-3166 S14). Reading Claude costs a CLI spawn that
  // health-checks every configured MCP server over the network, and this
  // handler runs on Plugins-page mount and on every window focus, so it runs
  // only when the catalog advertises a Claude connector. It stays here: its
  // environment carries values only main injects.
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
    // A Codex-home mismatch affects Codex only; keep Claude discovery working
    // while reporting Codex unavailable rather than silently reading another home.
    // Daemon outages (unavailable / connection loss) intentionally keep failing
    // closed per the core-daemon contract.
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
  // One provider being signed out must not hide the other's connectors.
  const claude = claudeAdvertised
    ? await listClaudeProviderConnectors()
    : { provider: 'claude' as const, connectors: [] };
  return [claude, codex];
}

/** Claude Code prefixes every claude.ai account connector with this. */
const CLAUDE_CONNECTOR_PREFIX = 'claude.ai ';

/** `claude mcp list` health-checks every configured server, so allow for it. */
const LIST_TIMEOUT_MS = 60_000;
const LIST_MAX_OUTPUT_BYTES = 512 * 1024;

/**
 * Auth sources that take precedence over the claude.ai login.
 *
 * Claude Code disables account connectors entirely when one of these is set —
 * the connector list is fetched with the claude.ai OAuth token, and an API key
 * means there is no such token in play. Worth surfacing, because the failure is
 * otherwise silent: the connectors simply never appear.
 */
const CLAUDE_API_KEY_ENV_VARS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
];

/** `claude mcp list` emits `name: detail - status`, one server per line. */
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

/**
 * Read the connector list from the provider's own CLI rather than from
 * Anthropic's `/v1/mcp_servers` endpoint.
 *
 * Going through the CLI means Canopy never reads the provider's credential
 * store and never depends on a private, beta-gated API shape. The cost is a
 * health check per configured server, which is why this is a user-triggered
 * settings action rather than anything on a hot path.
 */
export async function listClaudeProviderConnectors(): Promise<ProviderConnectorListResult> {
  const env = getEnhancedEnv();
  const apiKeyVar = CLAUDE_API_KEY_ENV_VARS.find((name) =>
    firstNonEmpty(env[name]),
  );
  if (apiKeyVar) {
    return {
      provider: 'claude',
      connectors: [],
      unavailableReason: 'api-key-precedence',
      detail: `${apiKeyVar} takes precedence over your claude.ai login, so account connectors are disabled.`,
    };
  }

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
  if (
    hasClaudeConnectorsDisabledWarning(stdout) ||
    hasClaudeConnectorsDisabledWarning(stderr)
  ) {
    return { ...claudeConnectorsDisabled(), alternateRoutes };
  }
  return {
    provider: 'claude',
    connectors: parseClaudeConnectorList(stdout),
    alternateRoutes,
  };
}

/**
 * Connected servers that are NOT account connectors.
 *
 * Claude serves some capabilities through plugins rather than account
 * connectors — Slack arrives as `plugin:slack:slack`, not `claude.ai Slack`.
 * Reporting only connectors tells a user whose Slack already works that they
 * need to connect Slack: true about the connector, wrong about whether they
 * have the capability.
 */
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
    // Only a working server is an alternate route. A failed one is not a
    // reason to stop offering the connector.
    if (!name || !status || !isConnectedStatus(status)) continue;
    routes.push({
      normalizedName: normalizeCapabilityName(name),
      serverName: name,
    });
  }
  return routes;
}

/**
 * Pull the account connectors out of `claude mcp list` output.
 *
 * Locally configured servers and account connectors share one list; only the
 * `claude.ai ` prefix distinguishes them. Anything else in that output is a
 * server the user added themselves, which Canopy already manages elsewhere and
 * must not double-report here.
 */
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

/**
 * The CLI marks health with a leading glyph and prose that varies by failure.
 * Treat only an explicit success as connected — an unreachable or
 * needs-authentication connector must not read as ready.
 */
function isConnectedStatus(status: string): boolean {
  // Anchored, because `\bconnected\b` also matches "Not connected" — a status
  // the CLI emits — and reporting that as linked is the one direction this
  // function must never get wrong.
  const trimmed = status.trim();
  return /^[✔✓]/.test(trimmed) || /^connected\b/i.test(trimmed);
}
