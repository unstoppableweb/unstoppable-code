import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import {
  McpServerDiskRepository,
  normalizePersistedMcpServerFile,
} from '@canopy/core-runtime/node/catalog/mcp-server-repository';
import type {
  McpHarnessStagingPort,
  McpHarnessStates,
} from '@canopy/core-runtime/node/catalog/mcp-harness-staging';
import {
  createPortableMcpHarnessStagers,
  stageMcpHarness,
  stagedMcpServer,
} from '@canopy/desktop-shared/node/mcp/harness-stagers';

function isAbsent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

async function readServerText(
  repository: McpServerDiskRepository,
  serverId: string,
): Promise<string | undefined> {
  try {
    return await readFile(repository.serverPath(serverId), 'utf8');
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
}

const digestOf = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

const CONFIGURATION_FENCE_TIMEOUT_MS = 15_000;

export function createDaemonMcpHarnessStagingPort(options: {
  dataRoot: string;
  home?: string;
  now?: () => string;
}): McpHarnessStagingPort {
  const repository = new McpServerDiskRepository(options.dataRoot);
  const home = options.home ?? homedir();
  const now = options.now ?? ((): string => new Date().toISOString());
  return {
    stage: async ({ serverId, configId, harnesses, facts }) => {
      const text = await readServerText(repository, serverId);
      if (text === undefined)
        throw new TypeError('This MCP server is not installed.');
      let server;
      try {
        server = stagedMcpServer(
          normalizePersistedMcpServerFile(JSON.parse(text), serverId),
          configId,
        );
      } catch {
        throw new TypeError('This MCP server could not be read.');
      }
      if (server === undefined)
        throw new TypeError('This MCP server has no configuration to install.');
      const states: McpHarnessStates = {};
      if (harnesses.length > 0) {
        const stagers = createPortableMcpHarnessStagers(facts, home);
        for (const harness of harnesses)
          states[harness] = await stageMcpHarness(
            stagers[harness],
            server,
            now,
          );
      }
      return { digest: digestOf(text), states };
    },
    digest: async (serverId) => {
      const text = await readServerText(repository, serverId);
      return text === undefined ? undefined : digestOf(text);
    },
    withConfigurationFence: async (work) => {
      await mkdir(options.dataRoot, { recursive: true });
      return withW5ProcessFileLocks(
        [join(resolve(options.dataRoot), 'mcp-servers', 'index.json')],
        {
          dataRoot: options.dataRoot,
          timeoutMs: CONFIGURATION_FENCE_TIMEOUT_MS,
        },
        work,
      );
    },
  };
}
