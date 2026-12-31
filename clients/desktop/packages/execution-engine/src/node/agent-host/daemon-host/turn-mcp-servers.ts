import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { CODEX_MCP_STDIO_LAUNCHER_COMMAND } from '@canopy/core-platform/codex-mcp-launcher';
import {
  WorkerAgentTurnMcpServersSchema,
  type WorkerAgentTurnMcpServer,
} from '@canopy/protocol/canopy-core';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { CodexConfig } from '../../../lib/codex-model-config';
import type { CodexPluginMaterializationPlugin } from '../../plugins/codex-plugin-compat';
import { projectCodexPluginWithoutMcpServers } from '../../plugins/codex-plugin-projection';

export interface TurnMcpServers {
  readonly servers: readonly WorkerAgentTurnMcpServer[];
  readonly digest: string;
}

export type ClaudeTurnMcpServer =
  | { readonly type: 'http'; readonly url: string }
  | {
      readonly type: 'stdio';
      readonly command: string;
      readonly args: string[];
      readonly env: Record<string, string>;
    };

export class TurnMcpServersRefusedError extends Error {
  constructor() {
    super("The app's MCP server list was refused.");
    this.name = 'TurnMcpServersRefusedError';
  }
}

const NAMES_OF_SERVERS_WITH_THEIR_OWN_CHECKS: ReadonlySet<string> = new Set([
  BRAND.tools.namespace,
  `${BRAND.tools.namespace}_app_advisor`,
  `${BRAND.tools.namespace}_pipeline_editor`,
]);

export function turnMcpServers(value: unknown): TurnMcpServers {
  const parsed = WorkerAgentTurnMcpServersSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.some(
      (server) =>
        NAMES_OF_SERVERS_WITH_THEIR_OWN_CHECKS.has(server.name) ||
        (server.kind === 'launcher' && !isAbsolute(server.temporaryFolder)),
    )
  )
    throw new TurnMcpServersRefusedError();
  const servers = parsed.data;
  return Object.freeze({
    servers: Object.freeze(servers),
    digest:
      servers.length === 0
        ? ''
        : createHash('sha256')
            .update(
              JSON.stringify(
                [...servers].sort((a, b) => (a.name < b.name ? -1 : 1)),
              ),
            )
            .digest('hex'),
  });
}

function launcherOf(
  server: Extract<WorkerAgentTurnMcpServer, { kind: 'launcher' }>,
): { command: string; args: string[]; env: Record<string, string> } {
  const { temporaryFolder } = server;
  return {
    command: process.execPath,
    args: [
      CODEX_MCP_STDIO_LAUNCHER_COMMAND,
      server.capabilityId,
      server.routeId,
    ],
    env: {
      TMPDIR: temporaryFolder,
      TMP: temporaryFolder,
      TEMP: temporaryFolder,
    },
  };
}

export function claudeTurnMcpServers({
  servers,
}: TurnMcpServers): Record<string, ClaudeTurnMcpServer> {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      server.kind === 'launcher'
        ? { type: 'stdio', ...launcherOf(server) }
        : { type: 'http', url: server.url },
    ]),
  );
}

const ALWAYS_ASK = 'prompt';

function askingPolicy(policy: WorkerAgentTurnMcpServer['policy']): CodexConfig {
  const { enabled_tools, disabled_tools, tools } = policy ?? {};
  return {
    ...(enabled_tools && { enabled_tools }),
    ...(disabled_tools && { disabled_tools }),
    default_tools_approval_mode: ALWAYS_ASK,
    ...(isRecord(tools) && {
      tools: Object.fromEntries(
        Object.entries(tools as CodexConfig).map(([tool, rule]) => [
          tool,
          {
            ...(isRecord(rule) && rule),
            approval_mode: ALWAYS_ASK,
          },
        ]),
      ),
    }),
  };
}

export function codexTurnMcpServers({ servers }: TurnMcpServers): CodexConfig {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      {
        ...(server.kind === 'launcher'
          ? launcherOf(server)
          : { url: server.url }),
        ...askingPolicy(server.policy),
        required: false,
      },
    ]),
  );
}

export function turnMcpContentIds({ servers }: TurnMcpServers): string[] {
  return servers
    .map(({ name, contentId, policy }) =>
      createHash('sha256')
        .update(JSON.stringify([name, contentId, policy ?? null]))
        .digest('hex'),
    )
    .sort();
}

async function namesServers(pluginPath: string): Promise<boolean> {
  const listed = await lstat(join(pluginPath, '.mcp.json')).then(
    () => true,
    () => false,
  );
  if (listed) return true;
  try {
    const manifest: unknown = JSON.parse(
      await readFile(join(pluginPath, '.codex-plugin', 'plugin.json'), 'utf8'),
    );
    return !isRecord(manifest) || manifest.mcpServers !== undefined;
  } catch {
    return true;
  }
}

export async function withoutCodexPluginServers<T>(
  dataRoot: string,
  plugins: readonly CodexPluginMaterializationPlugin[],
  use: (split: CodexPluginMaterializationPlugin[]) => Promise<T>,
): Promise<T> {
  const holdsServers = await Promise.all(
    plugins.map(
      async ({ provider, mode, removeMcpServers, pluginPath }) =>
        provider === 'codex' &&
        mode === 'native' &&
        (removeMcpServers || (await namesServers(pluginPath))),
    ),
  );
  const kept = plugins.map((plugin) => ({
    ...plugin,
    removeMcpServers: false,
  }));
  if (!holdsServers.includes(true)) return use(kept);
  const projectionRootDir = await mkdtemp(
    join(dataRoot, 'codex-capability-build-'),
  );
  try {
    return await use(
      kept.map((plugin, index) => {
        const source = plugins[index];
        if (!source || holdsServers[index] !== true) return plugin;
        const pluginPath = projectCodexPluginWithoutMcpServers({
          sourcePluginPath: source.pluginPath,
          marketplaceId: source.marketplaceId,
          pluginName: source.pluginName,
          projectionRootDir,
          warnings: [],
        });
        if (pluginPath === '')
          throw new Error("A plugin can't be split from its MCP servers.");
        return { ...plugin, pluginPath };
      }),
    );
  } finally {
    await rm(projectionRootDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}
