import {
  buildManagedMcpServerName,
  normalizeManagedMcpServerLabel,
} from '@canopy/execution-engine/node/plugins/mcp-server-name';
import type { McpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import { projectStandaloneMcpServersForCodex } from '@canopy/plugin-interop/projection';
import type { HarnessCompatibilityHarness } from '@canopy/protocol/plugins';
import {
  MCP_HARNESS_INSTALL_REASON_MAX_LENGTH,
  type McpHarnessInstallState,
} from '@canopy/protocol/mcp-servers';
import type { McpHarnessStagingFacts } from '@canopy/protocol/canopy-core';
import {
  buildCursorMcpServers,
  resolveMcpExecutable,
} from '../cursor/mcp-servers';
import { buildOpenCodeMcpServers } from '../opencode/mcp-servers';

// ---------------------------------------------------------------------------
// One Add for every harness (CAN-6815): the session adapters each harness
// stages a standalone server through, shared by Electron main and core-daemon
// (CAN-9911 T14). Claude and Codex are self-contained. Cursor and OpenCode
// read host facts main hands over (login-shell PATH, bundled binary directory,
// Cursor's advertised transports); nothing here reads an environment value,
// a credential or main's in-memory state. Copilot stays in main.
//
// Staging never reads or copies a credential: it hands each adapter the
// server's URL or command alone, without headers or tokens.
// ---------------------------------------------------------------------------

/** One server as a session hands it to an adapter, without secrets. */
export interface StagedMcpServer {
  readonly name: string;
  readonly definition: Readonly<Record<string, unknown>>;
}

/** Hands a server to one harness's adapter; throws why it was refused. */
export type McpHarnessStager = (
  server: StagedMcpServer,
) => void | Promise<void>;

/** The harnesses whose staging is portable (everything but Copilot). */
export type PortableMcpHarness = Exclude<
  HarnessCompatibilityHarness,
  'copilot'
>;

export const PORTABLE_MCP_HARNESSES: readonly PortableMcpHarness[] = [
  'claude',
  'codex',
  'cursor',
  'opencode',
];

export function isPortableMcpHarness(
  harness: string,
): harness is PortableMcpHarness {
  return (PORTABLE_MCP_HARNESSES as readonly string[]).includes(harness);
}

/** Each harness's display name, for user-facing messages. */
export const HARNESS_LABELS: Record<HarnessCompatibilityHarness, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  opencode: 'OpenCode',
};

export function refusedMcpHarness(
  harness: HarnessCompatibilityHarness,
  reason: string | undefined,
): Error {
  return new Error(
    reason ?? `${HARNESS_LABELS[harness]} did not accept this server.`,
  );
}

/**
 * The portable adapters, over the host facts main sent. `home` is the user's
 * home directory, where a session without a working directory starts.
 */
export function createPortableMcpHarnessStagers(
  facts: McpHarnessStagingFacts | undefined,
  home: string,
): Record<PortableMcpHarness, McpHarnessStager> {
  return {
    // The Claude Agent SDK takes the resolver's map as it is.
    claude: ({ definition }) => {
      const type = definition.type;
      if (
        !(type === 'http' && typeof definition.url === 'string') &&
        !(type === 'stdio' && typeof definition.command === 'string')
      )
        throw refusedMcpHarness('claude', undefined);
    },
    codex: ({ name, definition }) => {
      const projected = projectStandaloneMcpServersForCodex({
        pluginName: 'standalone',
        mcpServers: { [name]: definition },
      });
      if (projected.config[name] === undefined)
        throw refusedMcpHarness('codex', projected.warnings[0]);
    },
    cursor: async ({ name, definition }) => {
      // Without main's facts there is no PATH to look the command up on.
      if (facts === undefined) throw refusedMcpHarness('cursor', undefined);
      // The transports the installed CLI last advertised, and the executable
      // lookup a session uses, so a refusal a session would hit is recorded.
      const built = await buildCursorMcpServers({
        canopy: null,
        resolvedMcpServers: { [name]: definition },
        capabilities: { http: facts.cursor.http, sse: facts.cursor.sse },
        resolveExecutable: (command, base) =>
          resolveMcpExecutable(command, facts.path, base ?? home, home),
      });
      if (!built.servers.some((server) => server.name === name)) {
        const warning = built.warnings[0] ?? '';
        // Never embed the configured command or host paths in the staged
        // reason sent across the core-daemon boundary.
        const reason = warning.includes('was not found')
          ? 'Cursor could not find the configured command on this machine.'
          : warning.includes('MCP support')
            ? 'Cursor does not support this server transport.'
            : undefined;
        throw refusedMcpHarness('cursor', reason);
      }
    },
    opencode: ({ name, definition }) => {
      if (facts === undefined) throw refusedMcpHarness('opencode', undefined);
      const servers = buildOpenCodeMcpServers({
        definitions: { [name]: definition },
        cwd: home,
        hostPath: facts.path,
        bundledBinDir: facts.bundledBinDir,
      });
      if (!servers.some((server) => server.name === name))
        throw refusedMcpHarness('opencode', undefined);
    },
  };
}

/**
 * The server one configuration hands to a session, named as the plugin
 * resolver names it, with the URL or command alone.
 */
export function stagedMcpServer(
  file: McpServerFile,
  configId: string,
): StagedMcpServer | undefined {
  const { definition } = file.server;
  const config = file.server.configs.find((entry) => entry.id === configId);
  if (config === undefined) return undefined;
  const name = buildManagedMcpServerName({
    kind: 'dynamic',
    friendlyParts:
      normalizeManagedMcpServerLabel(config.name) !== 'default'
        ? [definition.name, config.name]
        : [definition.name],
    identityParts: [definition.id, config.id],
  });
  if (definition.type === 'http' && definition.url)
    return { name, definition: { type: 'http', url: definition.url } };
  if (definition.type === 'command' && definition.command)
    return {
      name,
      definition: {
        type: 'stdio',
        command: definition.command,
        args: [...(definition.args ?? []), ...config.extraArgs],
      },
    };
  return undefined;
}

const GENERIC_STAGE_FAILURE = 'This harness did not accept this server.';
const SENSITIVE_PATH_OR_URL_PATTERN =
  /https?:\/\/|(?:^|[\s"'(=])(?:[A-Za-z]:[\\/]|\/[A-Za-z0-9._-]+(?:\/[^\s"']+)+)/;

/** A refusal reason a row can show, never the configured command, URL or a host path. */
export function mcpHarnessFailureReason(
  cause: unknown,
  server: StagedMcpServer,
): string {
  const message = cause instanceof Error ? cause.message.trim() : '';
  if (!message) return GENERIC_STAGE_FAILURE;
  const configuredCommand =
    typeof server.definition.command === 'string' &&
    server.definition.command.length > 0
      ? server.definition.command
      : undefined;
  const configuredUrl =
    typeof server.definition.url === 'string' &&
    server.definition.url.length > 0
      ? server.definition.url
      : undefined;
  if (
    (configuredCommand !== undefined && message.includes(configuredCommand)) ||
    (configuredUrl !== undefined && message.includes(configuredUrl)) ||
    SENSITIVE_PATH_OR_URL_PATTERN.test(message)
  ) {
    return GENERIC_STAGE_FAILURE;
  }
  return message.slice(0, MCP_HARNESS_INSTALL_REASON_MAX_LENGTH);
}

/** Stages one harness and answers its state; a refusal keeps its reason. */
export async function stageMcpHarness(
  stager: McpHarnessStager,
  server: StagedMcpServer,
  now: () => string,
): Promise<McpHarnessInstallState> {
  try {
    await stager(server);
    return { status: 'installed', updatedAt: now() };
  } catch (cause) {
    return {
      status: 'failed',
      reason: mcpHarnessFailureReason(cause, server),
      updatedAt: now(),
    };
  }
}
